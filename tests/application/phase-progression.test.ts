const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const {
  PhaseNextUseCase,
  PhaseMergeUseCase,
  PhaseSyncUseCase,
  PhaseReleaseUseCase,
  PhaseMergeReleaseUseCase,
  PhaseVerifyReleaseUseCase,
  PhasePostReleaseUseCase,
  PhaseRecordCheckUseCase,
  PhaseStatusUseCase
} = require('../../dist/application');
const { PhaseCheckpoint } = require('../../dist/domain');
const { makePhaseDefinition } = require('../helpers/phase-fixtures.ts');
const {
  createPhaseEnvironment,
  makeStateSnapshot,
  makePhaseDirective
} = require('../helpers/phase-app.ts');

function fixedNow(iso = '2026-12-23T01:00:00.000Z') {
  return () => new Date(iso);
}

function makeNext(env: any, now = fixedNow()) {
  return new PhaseNextUseCase({
    definitionRepository: env.defRepo,
    checkpointRepository: env.checkpointRepo,
    gitGateway: env.git,
    githubGateway: env.github,
    issueReader: env.issueReader,
    now
  });
}

describe('Phase progression', () => {
  test('PH-PROG-1 advances a multi-issue phase from start to complete with delegated issue directives', async () => {
    const raw = makePhaseDefinition();
    raw.issues = [
      { number: 601, rationale: 'first issue', mode: 'auto', risks: [] },
      { number: 602, rationale: 'second issue', mode: 'auto', risks: [] }
    ];
    const env = createPhaseEnvironment({ definition: raw, seedCheckpoint: true });
    try {
      env.git.branches = ['main', 'phase/593-smoke'];
      env.git.current = 'phase/593-smoke';
      env.github.checkStatuses = {
        701: [{ name: 'ci', state: 'SUCCESS', bucket: 'pass' }],
        702: [{ name: 'ci', state: 'SUCCESS', bucket: 'pass' }],
        801: [{ name: 'release-ci', state: 'SUCCESS', bucket: 'pass' }]
      };
      const pr701 = {
        number: 701,
        title: 'PR for 601',
        body: 'Closes #601',
        state: 'OPEN',
        baseRefName: 'phase/593-smoke',
        headRefName: 'task/601-smoke',
        headRefOid: 'sha-601',
        url: 'https://github.com/example/repo/pull/701',
        merged: false,
        labels: []
      };
      const pr702 = {
        number: 702,
        title: 'PR for 602',
        body: 'Closes #602',
        state: 'OPEN',
        baseRefName: 'phase/593-smoke',
        headRefName: 'task/602-smoke',
        headRefOid: 'sha-602',
        url: 'https://github.com/example/repo/pull/702',
        merged: false,
        labels: []
      };
      env.github.pullRequestList = [pr701, pr702];

      // 1. start first issue
      let next = await makeNext(env).execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(next.actionType, 'start_issue');
      assert.strictEqual(next.step, 'ISSUE');
      assert.strictEqual(next.currentIssue, 601);
      assert.strictEqual(next.actionable, true);
      assert.ok(next.nextCommand.includes('codeloop plan --issue 601'));

      // 2. resume through delegated issue directive
      env.issueReader.snapshots[601] = makeStateSnapshot(601, 'PLAN');
      const planDirective = makePhaseDirective({
        currentStage: 'PLAN',
        nextStage: 'PLAN',
        actionType: 'subagent',
        role: 'planner',
        humanSummary: 'Dispatch planner',
        invocationPayload: { Subagents: [{ TypeName: 'self', Role: 'planner', Model: 'pro', Workspace: 'share', Prompt: 'plan' }] }
      });
      env.issueReader.directives[601] = planDirective;
      next = await makeNext(env).execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(next.actionType, 'resume_issue');
      assert.strictEqual(next.step, 'ISSUE');
      assert.strictEqual(next.issueDirective!.actionType, planDirective.actionType);
      assert.strictEqual(next.issueDirective!.role, planDirective.role);
      assert.deepStrictEqual(next.issueDirective!.invocationPayload, planDirective.invocationPayload);

      // 3. issue completed -> checks green -> comment grace wait -> merge directive
      env.issueReader.snapshots[601] = makeStateSnapshot(601, 'COMPLETED');
      env.issueReader.directives[601] = makePhaseDirective({
        currentStage: 'COMPLETED',
        nextStage: 'COMPLETED',
        actionType: 'completed'
      });
      const graceWait = await makeNext(env, fixedNow('2026-12-23T01:00:00.000Z')).execute({
        phaseId: 'phase-593',
        workspaceDir: env.dir
      });
      assert.strictEqual(graceWait.actionType, 'await_checks');
      assert.strictEqual(graceWait.step, 'AWAIT_CHECKS');
      const afterGrace = await makeNext(env, fixedNow('2026-12-23T01:00:31.000Z')).execute({
        phaseId: 'phase-593',
        workspaceDir: env.dir
      });
      assert.strictEqual(afterGrace.actionType, 'merge_pr');
      assert.strictEqual(afterGrace.step, 'MERGE');
      assert.strictEqual(afterGrace.pr!.number, 701);
      assert.strictEqual(afterGrace.pr!.headSha, 'sha-601');
      assert.strictEqual(afterGrace.nextCommand, 'codeloop phase merge phase-593');

      // 4. mechanical merge records merge commit
      const mergeRes = await new PhaseMergeUseCase({
        definitionRepository: env.defRepo,
        checkpointRepository: env.checkpointRepo,
        githubGateway: env.github,
        issueReader: env.issueReader,
        now: fixedNow('2026-12-23T01:00:31.000Z')
      }).execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(mergeRes.checkpoint.issues[0].status, 'MERGED');
      assert.strictEqual(mergeRes.checkpoint.issues[0].mergeCommit, 'merge-sha-593');
      assert.strictEqual(env.github.mergedCalls.length, 1);
      assert.strictEqual(env.github.mergedCalls[0].method, 'merge');
      assert.strictEqual(env.github.mergedCalls[0].expectedHeadOid, 'sha-601');
      assert.strictEqual(mergeRes.checkpoint.currentStep, 'SYNC');

      // 5. sync closes issue and posts umbrella progress exactly once
      env.git.ancestors.add('merge-sha-593->phase/593-smoke');
      const syncUseCase = new PhaseSyncUseCase({
        definitionRepository: env.defRepo,
        checkpointRepository: env.checkpointRepo,
        gitGateway: env.git,
        githubGateway: env.github,
        syncRunner: { execute: async () => ({ success: true, message: 'synced' }) },
        now: fixedNow()
      });
      const sync1 = await syncUseCase.execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(sync1.checkpoint.issues[0].status, 'SYNCED');
      assert.ok(env.github.closedIssues.includes(601));
      const progressPosts = env.github.postedComments.filter((c: any) => c.comment.includes('codeloop-phase-progress:phase-593:601:merge-sha-593'));
      assert.strictEqual(progressPosts.length, 1);
      const sync2 = await syncUseCase.execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(sync2.checkpoint.issues[0].status, 'SYNCED');
      assert.strictEqual(
        env.github.postedComments.filter((c: any) => c.comment.includes('codeloop-phase-progress:phase-593:601:merge-sha-593')).length,
        1,
        'sync rerun must not duplicate progress comment'
      );

      // 6. next advances to second issue
      next = await makeNext(env).execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(next.actionType, 'start_issue');
      assert.strictEqual(next.currentIssue, 602);
      assert.strictEqual(next.currentIssueIndex, 1);

      // 7. second issue completes, waits comment grace, merges, syncs
      env.issueReader.snapshots[602] = makeStateSnapshot(602, 'COMPLETED');
      env.issueReader.directives[602] = makePhaseDirective({
        currentStage: 'COMPLETED',
        nextStage: 'COMPLETED',
        actionType: 'completed'
      });
      const secondGraceWait = await makeNext(env, fixedNow('2026-12-23T01:00:31.000Z')).execute({
        phaseId: 'phase-593',
        workspaceDir: env.dir
      });
      assert.strictEqual(secondGraceWait.actionType, 'await_checks');
      const secondAfterGrace = await makeNext(env, fixedNow('2026-12-23T01:01:02.000Z')).execute({
        phaseId: 'phase-593',
        workspaceDir: env.dir
      });
      assert.strictEqual(secondAfterGrace.actionType, 'merge_pr');
      assert.strictEqual(secondAfterGrace.pr!.number, 702);
      (env.github as any).mergeCommitSha = 'merge-sha-602';
      const merge2 = await new PhaseMergeUseCase({
        definitionRepository: env.defRepo,
        checkpointRepository: env.checkpointRepo,
        githubGateway: env.github,
        issueReader: env.issueReader,
        now: fixedNow('2026-12-23T01:01:02.000Z')
      }).execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(merge2.checkpoint.issues[1].mergeCommit, 'merge-sha-602');
      env.git.ancestors.add('merge-sha-602->phase/593-smoke');
      const syncB = await syncUseCase.execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(syncB.checkpoint.issues[1].status, 'SYNCED');
      assert.ok(env.github.closedIssues.includes(602));

      // 8. all issues closed -> release directive
      next = await makeNext(env).execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(next.actionType, 'release');
      assert.strictEqual(next.step, 'RELEASE');
      assert.strictEqual(next.nextCommand, 'codeloop phase release phase-593');

      // 9. prepare release PR
      const releasePr = {
        number: 801,
        title: 'release: Milestone Release phase/593-smoke',
        body: 'release body',
        state: 'OPEN',
        baseRefName: 'main',
        headRefName: 'phase/593-smoke',
        headRefOid: 'release-sha',
        url: 'https://github.com/example/repo/pull/801',
        merged: false,
        labels: ['release:patch']
      };
      env.github.pullRequestsByNumber[801] = releasePr;
      (env.github as any).mergeCommitSha = 'release-merge-sha';
      env.git.files['package.json'] = '{"version":"0.1.0"}\n';
      const releaseUseCase = new PhaseReleaseUseCase({
        definitionRepository: env.defRepo,
        checkpointRepository: env.checkpointRepo,
        gitGateway: env.git,
        githubGateway: env.github,
        commandExecutor: env.executor,
        milestoneRelease: {
          execute: async (params: any) => {
            assert.strictEqual(params.expectedReleaseLabel, 'release:patch');
            return {
              success: true,
              phaseBranch: 'phase/593-smoke',
              baseBranch: 'main',
              dryRun: params.dryRun === true,
              message: 'prepared',
              evaluation: { releaseLabel: 'release:patch' },
              pullRequest: releasePr
            };
          }
        },
        now: fixedNow()
      });
      const releaseRes = await releaseUseCase.execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(releaseRes.checkpoint.release.status, 'PR_OPEN');
      assert.strictEqual(releaseRes.checkpoint.release.prNumber, 801);
      assert.strictEqual(releaseRes.checkpoint.currentStep, 'RELEASE_CHECKS');

      // 10. release checks green -> merge release directive
      next = await makeNext(env).execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(next.actionType, 'merge_release');
      assert.strictEqual(next.step, 'RELEASE_MERGE');
      assert.strictEqual(next.nextCommand, 'codeloop phase merge-release phase-593');

      // 11. merge release
      const mergeRelease = await new PhaseMergeReleaseUseCase({
        definitionRepository: env.defRepo,
        checkpointRepository: env.checkpointRepo,
        githubGateway: env.github,
        now: fixedNow()
      }).execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(mergeRelease.checkpoint.release.status, 'MERGED');
      assert.strictEqual(mergeRelease.checkpoint.release.mergeCommit, 'release-merge-sha');
      assert.strictEqual(mergeRelease.checkpoint.currentStep, 'VERIFY_RELEASE');

      // 12. verify version/tag and reach post-release checklist human gate
      const verifyRes = await new PhaseVerifyReleaseUseCase({
        definitionRepository: env.defRepo,
        checkpointRepository: env.checkpointRepo,
        gitGateway: env.git,
        commandExecutor: env.executor,
        now: fixedNow()
      }).execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(verifyRes.checkpoint.release.status, 'VERIFIED');
      assert.strictEqual(verifyRes.checkpoint.release.verifiedVersion, '0.1.0');
      assert.ok(env.git.calls.fetchBase.includes('main'));
      assert.strictEqual(verifyRes.checkpoint.currentStep, 'POST_RELEASE');

      // 13. next sees post-release checklist pending -> human gate
      next = await makeNext(env).execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(next.step, 'POST_RELEASE');
      assert.strictEqual(next.actionType, 'human_gate');
      assert.strictEqual(next.humanGate!.checklist[0], 'Confirm smoke');
      assert.ok(next.nextCommand.includes('codeloop phase record-check phase-593 smoke-checklist'));

      // 14. record checklist and complete with final summary
      const recordRes = await new PhaseRecordCheckUseCase({
        definitionRepository: env.defRepo,
        checkpointRepository: env.checkpointRepo,
        now: fixedNow()
      }).execute({
        phaseId: 'phase-593',
        checkId: 'smoke-checklist',
        status: 'passed',
        reason: 'ok',
        workspaceDir: env.dir
      });
      assert.strictEqual(recordRes.checkpoint.postRelease.checks[0].status, 'passed');
      next = await makeNext(env).execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(next.actionType, 'complete');
      assert.strictEqual(next.step, 'COMPLETE');
      assert.strictEqual(next.actionable, false);
      const loaded = env.checkpointRepo.load('phase-593')!;
      assert.strictEqual(loaded.currentStep, 'COMPLETE');
      assert.strictEqual(loaded.reporting.finalSummaryPosted, true);
      const summaryPost = env.github.postedComments.find((c: any) => c.comment.includes('codeloop-phase-summary:phase-593'));
      assert.ok(summaryPost, 'final summary comment must be posted');
      const summary = summaryPost.comment;
      assert.ok(summary.includes('Issues:'));
      assert.ok(summary.includes('PRs:'));
      assert.ok(summary.includes('Merge commits:'));
      assert.ok(summary.includes('Triage rounds:'));
      assert.ok(summary.includes('Review rounds:'));
      assert.ok(summary.includes('Release: VERIFIED'));
      assert.ok(summary.includes('Tag:'));
      assert.ok(summary.includes('smoke-checklist=passed'));
      assert.ok(summary.includes('Stop reason:'));
    } finally {
      env.cleanup();
    }
  });

  test('PH-PROG-2 resumes after interruption from persisted checkpoint without disturbing other issue checkpoints', async () => {
    const raw = makePhaseDefinition();
    raw.issues = [
      { number: 601, rationale: 'first', mode: 'auto', risks: [] },
      { number: 602, rationale: 'second', mode: 'auto', risks: [] }
    ];
    const env = createPhaseEnvironment({
      definition: raw,
      seedCheckpoint: true,
      checkpointOverrides: {
        currentStep: 'ISSUE',
        currentIssueIndex: 1,
        issues: [{ status: 'SYNCED', mergeCommit: 'merge-a' }, { status: 'PENDING' }]
      }
    });
    try {
      fs.mkdirSync(path.join(env.dir, '.agyloop', 'tasks'), { recursive: true });
      const otherPath = path.join(env.dir, '.agyloop', 'tasks', '777.json');
      const otherBytes = '{"issue":777,"currentStage":"PLAN"}\n';
      fs.writeFileSync(otherPath, otherBytes);

      // Persist a fresh phase checkpoint through another repository instance.
      const loaded = env.checkpointRepo.load('phase-593');
      assert.ok(loaded);
      env.checkpointRepo.save(loaded!.withIssue(1, { status: 'ACTIVE' }, '2026-12-23T00:30:00.000Z'));

      // Construct fresh use case/repository over the same workspace.
      const { FilePhaseCheckpointRepository, FilePhaseDefinitionRepository } = require('../../dist/infrastructure');
      const freshCheckpointRepo = new FilePhaseCheckpointRepository({ workspaceDir: env.dir });
      const freshDefRepo = new FilePhaseDefinitionRepository();
      const fresh = new PhaseNextUseCase({
        definitionRepository: freshDefRepo,
        checkpointRepository: freshCheckpointRepo,
        gitGateway: env.git,
        githubGateway: env.github,
        issueReader: env.issueReader,
        now: fixedNow()
      });
      const result = await fresh.execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(result.currentIssueIndex, 1);
      assert.strictEqual(result.currentIssue, 602);
      assert.strictEqual(result.step, 'ISSUE');
      assert.strictEqual(result.actionType, 'start_issue');
      assert.strictEqual(fs.readFileSync(otherPath, 'utf8'), otherBytes, 'other issue checkpoint bytes must be untouched');
      const reloaded = freshCheckpointRepo.load('phase-593');
      assert.ok(reloaded);
      assert.strictEqual(reloaded!.currentIssueIndex, 1);
      assert.strictEqual(reloaded!.issues[0].status, 'SYNCED');
    } finally {
      env.cleanup();
    }
  });

  test('PH-PROG-3 enforces issue mode hints for discovery-first and plan-first starts', async () => {
    const rows = [
      { mode: 'bug', expectedType: '--type discovery' },
      { mode: 'discovery', expectedType: '--type discovery' },
      { mode: 'enhancement', expectedType: '--type implementation' },
      { mode: 'plan', expectedType: '--type implementation' },
      { mode: 'auto', expectedType: null }
    ];
    for (const row of rows) {
      const raw = makePhaseDefinition();
      raw.issues = [{ number: 601, rationale: 'mode', mode: row.mode, risks: [] }];
      const env = createPhaseEnvironment({ definition: raw, seedCheckpoint: true });
      try {
        const next = await makeNext(env).execute({ phaseId: 'phase-593', workspaceDir: env.dir });
        assert.strictEqual(next.actionType, 'start_issue');
        assert.ok(next.nextCommand!.includes('codeloop plan --issue 601'), next.nextCommand!);
        if (row.expectedType) {
          assert.ok(next.nextCommand!.includes(row.expectedType), `${row.mode}: ${next.nextCommand}`);
        } else {
          assert.ok(!next.nextCommand!.includes('--type'), `${row.mode}: ${next.nextCommand}`);
        }
        assert.strictEqual(next.branchInfoCommand, 'codeloop branch-info --issue 601');
        assert.strictEqual(next.expectedCollectorBase, 'phase/593-smoke');
      } finally {
        env.cleanup();
      }
    }
  });

  test('PH-PROG-4 preserves plan, gate, approval, review and triage failure paths through delegated issue directives', async () => {
    const cases = [
      { stage: 'PLAN', actionType: 'subagent', role: 'planner' },
      { stage: 'APPROVAL', actionType: 'human_gate', role: undefined },
      { stage: 'QUALITY_GATE', actionType: 'human_gate', role: undefined },
      { stage: 'REVIEW', actionType: 'human_gate', role: undefined },
      { stage: 'TRIAGE', actionType: 'subagent', role: 'triage' }
    ];
    for (const item of cases) {
      const env = createPhaseEnvironment({ seedCheckpoint: true });
      try {
        env.issueReader.snapshots[593] = makeStateSnapshot(593, item.stage);
        const directive = makePhaseDirective({
          currentStage: item.stage,
          nextStage: item.stage,
          actionType: item.actionType,
          role: item.role,
          humanSummary: `delegated ${item.stage}`,
          title: `Issue ${item.stage}`,
          invocationPayload: item.actionType === 'subagent'
            ? { Subagents: [{ TypeName: 'self', Role: item.role, Model: 'inherit', Workspace: 'share', Prompt: `p-${item.stage}` }] }
            : undefined
        });
        env.issueReader.directives[593] = directive;
        const cpPath = env.checkpointRepo.getCheckpointPath('phase-593');
        const before = fs.readFileSync(cpPath, 'utf8');
        const next = await makeNext(env).execute({ phaseId: 'phase-593', workspaceDir: env.dir, dryRun: true });
        assert.strictEqual(next.step, 'ISSUE', item.stage);
        assert.strictEqual(next.actionType, 'resume_issue', item.stage);
        assert.notStrictEqual(next.actionType, 'merge_pr');
        assert.notStrictEqual(next.actionType, 'complete');
        assert.strictEqual(next.issueDirective!.currentStage, item.stage);
        assert.strictEqual(next.issueDirective!.nextStage, item.stage);
        assert.strictEqual(next.issueDirective!.actionType, item.actionType);
        assert.strictEqual(next.issueDirective!.role, item.role);
        assert.deepStrictEqual(next.issueDirective!.invocationPayload, directive.invocationPayload);
        assert.strictEqual(next.issueDirective!.humanSummary, directive.humanSummary);
        assert.strictEqual(fs.readFileSync(cpPath, 'utf8'), before, 'dry-run must not write');
        assert.strictEqual(env.github.mergedCalls.length, 0);
      } finally {
        env.cleanup();
      }
    }
  });

  test('PH-PROG-5 reports blocked and human-gate states without inventing completion', async () => {
    const blockedEnv = createPhaseEnvironment({
      seedCheckpoint: true,
      checkpointOverrides: {
        currentStep: 'BLOCKED',
        currentIssueIndex: 0,
        stop: {
          code: 'checks_failed',
          reason: 'ci failed',
          humanGate: false,
          recordedAt: '2026-12-23T00:00:00.000Z'
        }
      }
    });
    try {
      const cpPath = blockedEnv.checkpointRepo.getCheckpointPath('phase-593');
      const before = fs.readFileSync(cpPath, 'utf8');
      const first = await makeNext(blockedEnv).execute({ phaseId: 'phase-593', workspaceDir: blockedEnv.dir });
      assert.strictEqual(first.actionType, 'blocked');
      assert.strictEqual(first.actionable, false);
      assert.strictEqual(first.stop!.code, 'checks_failed');
      assert.strictEqual(first.stop!.reason, 'ci failed');
      assert.strictEqual(first.stop!.humanGate, false);
      const second = await makeNext(blockedEnv).execute({ phaseId: 'phase-593', workspaceDir: blockedEnv.dir });
      assert.deepStrictEqual(second.stop, first.stop);
      assert.strictEqual(second.actionType, 'blocked');
      assert.strictEqual(fs.readFileSync(cpPath, 'utf8'), before, 'blocked next must not write');
    } finally {
      blockedEnv.cleanup();
    }

    const checklistEnv = createPhaseEnvironment({
      seedCheckpoint: true,
      checkpointOverrides: {
        currentStep: 'POST_RELEASE',
        currentIssueIndex: 1,
        release: {
          status: 'VERIFIED',
          prNumber: 801,
          prUrl: 'https://github.com/example/repo/pull/801',
          headSha: 'rel-sha',
          mergeCommit: 'rel-merge',
          label: 'release:patch',
          targetVersion: '0.1.0',
          tagName: null,
          tagSha: null,
          verifiedVersion: '0.1.0',
          verificationEvidence: 'verified',
          tagObservedAt: null,
          stopReason: null
        },
        postRelease: {
          status: 'PENDING',
          checks: [{ id: 'smoke-checklist', status: 'pending', reason: null, evidence: null, recordedAt: null }]
        }
      }
    });
    try {
      const cpPath = checklistEnv.checkpointRepo.getCheckpointPath('phase-593');
      const before = fs.readFileSync(cpPath, 'utf8');
      const first = await makeNext(checklistEnv).execute({ phaseId: 'phase-593', workspaceDir: checklistEnv.dir });
      assert.strictEqual(first.actionType, 'human_gate');
      assert.strictEqual(first.actionable, false);
      assert.strictEqual(first.step, 'POST_RELEASE');
      assert.deepStrictEqual(first.humanGate!.checklist, ['Confirm smoke']);
      assert.ok(first.humanGate!.command.includes('codeloop phase record-check phase-593 smoke-checklist'));
      const second = await makeNext(checklistEnv).execute({ phaseId: 'phase-593', workspaceDir: checklistEnv.dir });
      assert.strictEqual(second.actionType, 'human_gate');
      assert.strictEqual(fs.readFileSync(cpPath, 'utf8'), before, 'human gate next must not write progress');
    } finally {
      checklistEnv.cleanup();
    }
  });

  test('PH-PROG-6 redacts secrets embedded in delegated issue directives', async () => {
    const raw = makePhaseDefinition();
    raw.reporting = { updateUmbrella: true, redactPatterns: ['private\\.example\\.com'] };
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    const env = createPhaseEnvironment({ definition: raw, seedCheckpoint: true });
    try {
      env.issueReader.snapshots[593] = makeStateSnapshot(593, 'PLAN');
      env.issueReader.directives[593] = makePhaseDirective({
        currentStage: 'PLAN',
        nextStage: 'PLAN',
        actionType: 'subagent',
        role: 'planner',
        title: `Plan ${secret}`,
        description: `See https://user:pass@host/path and https://private.example.com/dashboard`,
        humanSummary: `Dispatch planner with token=${secret}`,
        invocationPayload: {
          Subagents: [
            {
              TypeName: 'self',
              Role: 'planner',
              Model: 'pro',
              Workspace: 'share',
              Prompt: `Use ${secret} at https://private.example.com/dashboard`
            }
          ]
        }
      });
      const next = await makeNext(env).execute({ phaseId: 'phase-593', workspaceDir: env.dir, dryRun: true });
      assert.strictEqual(next.actionType, 'resume_issue');
      assert.strictEqual(next.issueDirective!.actionType, 'subagent');
      assert.strictEqual(next.issueDirective!.role, 'planner');
      const serialized = JSON.stringify(next.issueDirective);
      assert.ok(!serialized.includes(secret));
      assert.ok(!serialized.includes('user:pass'));
      assert.ok(!serialized.includes('private.example.com'));
      assert.ok(serialized.includes('[REDACTED]'));
    } finally {
      env.cleanup();
    }
  });

  test('PH-PROG-7 next sync path verifies live merge state and posts umbrella progress once', async () => {
    const env = createPhaseEnvironment({
      seedCheckpoint: true,
      checkpointOverrides: {
        currentStep: 'SYNC',
        issues: [{ status: 'MERGED', prNumber: 701, mergeCommit: 'mc-593', headSha: 'sha-593' }]
      }
    });
    try {
      env.git.ancestors.add('mc-593->phase/593-smoke');
      env.github.issuesByNumber[593].state = 'CLOSED';
      env.github.pullRequestList = [
        {
          number: 701,
          title: 'PR for 593',
          body: 'Closes #593',
          state: 'MERGED',
          baseRefName: 'phase/593-smoke',
          headRefName: 'task/593-smoke',
          headRefOid: 'sha-593',
          url: 'https://github.com/example/repo/pull/701',
          merged: true,
          mergeCommitSha: 'mc-593',
          labels: []
        }
      ];
      const first = await makeNext(env).execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(first.actionType, 'release');
      const progress = env.github.postedComments.filter((c: any) =>
        c.comment.includes('codeloop-phase-progress:phase-593:593:mc-593')
      );
      assert.strictEqual(progress.length, 1);
      const saved = env.checkpointRepo.load('phase-593')!;
      assert.strictEqual(saved.issues[0].status, 'SYNCED');
      assert.strictEqual(saved.reporting.lastProgressIssue, 593);
      assert.strictEqual(saved.reporting.lastProgressMergeCommit, 'mc-593');
      const second = await makeNext(env).execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(second.actionType, 'release');
      assert.strictEqual(
        env.github.postedComments.filter((c: any) => c.comment.includes('codeloop-phase-progress:phase-593:593:mc-593')).length,
        1,
        'progress update must be idempotent'
      );
    } finally {
      env.cleanup();
    }

    const mismatchEnv = createPhaseEnvironment({
      seedCheckpoint: true,
      checkpointOverrides: {
        currentStep: 'SYNC',
        issues: [{ status: 'MERGED', prNumber: 701, mergeCommit: 'mc-593', headSha: 'sha-593' }]
      }
    });
    try {
      mismatchEnv.git.ancestors.add('mc-593->phase/593-smoke');
      mismatchEnv.github.issuesByNumber[593].state = 'CLOSED';
      mismatchEnv.github.pullRequestList = [
        {
          number: 701,
          title: 'PR for 593',
          body: 'Closes #593',
          state: 'MERGED',
          baseRefName: 'phase/593-smoke',
          headRefName: 'task/593-smoke',
          headRefOid: 'sha-593',
          url: 'https://github.com/example/repo/pull/701',
          merged: true,
          mergeCommitSha: 'different-sha',
          labels: []
        }
      ];
      const result = await makeNext(mismatchEnv).execute({ phaseId: 'phase-593', workspaceDir: mismatchEnv.dir });
      assert.strictEqual(result.actionType, 'blocked');
      assert.strictEqual(result.stop!.code, 'merge_commit_unverifiable');
      assert.strictEqual(mismatchEnv.github.postedComments.length, 0);
      assert.strictEqual(mismatchEnv.checkpointRepo.load('phase-593')!.issues[0].status, 'MERGED');
    } finally {
      mismatchEnv.cleanup();
    }
  });

  test('PH-PROG-8 phase next redacts PR URLs and release fields in output and saved checkpoints', async () => {
    const raw = makePhaseDefinition();
    raw.reporting = { updateUmbrella: true, redactPatterns: ['secret-host\\.example'] };
    const env = createPhaseEnvironment({
      definition: raw,
      seedCheckpoint: true,
      checkpointOverrides: {
        issues: [{ status: 'ACTIVE' }],
        release: {
          status: 'VERIFIED',
          prNumber: 802,
          prUrl: 'https://secret-host.example/repo/pull/802',
          headSha: 'rel-sha',
          mergeCommit: 'rel-merge',
          label: 'release:patch',
          targetVersion: '0.1.0',
          tagName: 'v0.1.0',
          tagSha: 'rel-merge',
          verifiedVersion: '0.1.0',
          verificationEvidence: 'evidence at secret-host.example',
          tagObservedAt: null,
          checksStartedAt: null,
          stopReason: null
        }
      }
    });
    try {
      env.issueReader.snapshots[593] = makeStateSnapshot(593, 'COMPLETED');
      env.issueReader.directives[593] = makePhaseDirective({
        currentStage: 'COMPLETED',
        nextStage: 'COMPLETED',
        actionType: 'completed'
      });
      env.github.pullRequestList = [
        {
          number: 701,
          title: 'PR for 593',
          body: 'Closes #593',
          state: 'OPEN',
          baseRefName: 'phase/593-smoke',
          headRefName: 'task/593-smoke',
          headRefOid: 'sha-593',
          url: 'https://secret-host.example/repo/pull/701',
          merged: false,
          labels: []
        }
      ];
      env.github.checkStatuses = {
        701: [{ name: 'ci', state: 'SUCCESS', bucket: 'pass' }]
      };
      const next = await makeNext(env, fixedNow('2026-12-23T01:00:00.000Z')).execute({
        phaseId: 'phase-593',
        workspaceDir: env.dir
      });
      const serializedNext = JSON.stringify(next);
      assert.ok(!serializedNext.includes('secret-host.example'), serializedNext);
      assert.ok(serializedNext.includes('[REDACTED]'));
      assert.ok(next.pr!.url.includes('[REDACTED]'));
      assert.ok(next.release.prUrl!.includes('[REDACTED]'));
      assert.ok(next.release.verificationEvidence!.includes('[REDACTED]'));
      assert.ok(!JSON.stringify(next.issue).includes('secret-host.example'));

      const saved = env.checkpointRepo.load('phase-593')!;
      assert.ok(!JSON.stringify(saved).includes('secret-host.example'));
      assert.ok(saved.issues[0].prUrl!.includes('[REDACTED]'));
      assert.ok(saved.release.prUrl!.includes('[REDACTED]'));
      assert.ok(saved.release.verificationEvidence!.includes('[REDACTED]'));
    } finally {
      env.cleanup();
    }
  });
});
