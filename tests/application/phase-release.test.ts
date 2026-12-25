const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const {
  PhaseReleaseUseCase,
  PhaseVerifyReleaseUseCase,
  PhaseNextUseCase,
  PhaseMergeReleaseUseCase,
  MilestoneReleaseUseCase
} = require('../../dist/application');
const { MilestoneReleaseError, PhaseOrchestrationError } = require('../../dist/domain');
const { FakeCommandExecutor } = require('../helpers/fakes/command-executor.ts');
const { makePhaseDefinition } = require('../helpers/phase-fixtures.ts');
const { createPhaseEnvironment } = require('../helpers/phase-app.ts');

function fixedNow(iso = '2026-12-23T01:00:00.000Z') {
  return () => new Date(iso);
}

function releaseReadyEnv(options: Record<string, any> = {}) {
  const raw = options.definition ?? makePhaseDefinition();
  const env = createPhaseEnvironment({
    definition: raw,
    seedCheckpoint: true,
    checkpointOverrides: {
      currentStep: 'RELEASE',
      currentIssueIndex: 1,
      issues: [{ status: 'SYNCED', prNumber: 701, mergeCommit: 'mc-593' }],
      ...(options.checkpointOverrides ?? {})
    }
  });
  if (options.closeIssues !== false) {
    env.github.issuesByNumber[593].state = 'CLOSED';
  }
  env.git.branches = ['main', 'phase/593-smoke'];
  env.git.current = 'phase/593-smoke';
  return env;
}

function releasePrFixture(overrides: Record<string, any> = {}) {
  return {
    number: 801,
    title: 'release: Milestone Release phase/593-smoke',
    body: 'release',
    state: 'OPEN',
    baseRefName: 'main',
    headRefName: 'phase/593-smoke',
    headRefOid: 'release-sha',
    url: 'https://github.com/example/repo/pull/801',
    merged: false,
    labels: ['release:patch'],
    ...overrides
  };
}

function makeRunner(calls: any[], options: Record<string, any> = {}) {
  return {
    execute: async (params: any) => {
      calls.push(params);
      if (options.error) throw options.error;
      const label = options.releaseLabel ?? 'release:patch';
      return {
        success: true,
        phaseBranch: options.phaseBranch ?? 'phase/593-smoke',
        baseBranch: options.baseBranch ?? 'main',
        dryRun: params.dryRun === true,
        message: options.message ?? 'Milestone release prepared.',
        evaluation: { releaseLabel: label },
        ...(params.dryRun ? {} : { pullRequest: options.pullRequest ?? releasePrFixture({ labels: [label] }) })
      };
    }
  };
}

function verifyEnv(options: Record<string, any> = {}) {
  const raw = options.definition ?? makePhaseDefinition();
  const env = createPhaseEnvironment({
    definition: raw,
    seedCheckpoint: true,
    checkpointOverrides: {
      currentStep: 'VERIFY_RELEASE',
      currentIssueIndex: 1,
      issues: [{ status: 'SYNCED', prNumber: 701, mergeCommit: 'mc-593' }],
      release: {
        status: 'MERGED',
        prNumber: 801,
        prUrl: 'https://github.com/example/repo/pull/801',
        headSha: 'release-sha',
        mergeCommit: 'release-merge',
        label: 'release:patch',
        targetVersion: '0.1.0',
        tagName: null,
        tagSha: null,
        verifiedVersion: null,
        verificationEvidence: null,
        tagObservedAt: null,
        stopReason: null,
        ...(options.release ?? {})
      }
    }
  });
  env.git.files['package.json'] = options.packageJson ?? '{"version":"0.1.0"}\n';
  return env;
}

function verifyAt(env: any, executor?: any, options: Record<string, any> = {}) {
  return new PhaseVerifyReleaseUseCase({
    definitionRepository: env.defRepo,
    checkpointRepository: env.checkpointRepo,
    gitGateway: env.git,
    commandExecutor: executor,
    now: () => new Date(options.now ?? '2026-12-23T01:00:00.000Z')
  }).execute({ phaseId: 'phase-593', workspaceDir: env.dir, dryRun: options.dryRun === true });
}

describe('Phase release handling', () => {
  test('PH-REL-1 blocks release while implementation issues remain open or umbrella is missing', async () => {
    // open ordered issue
    const openEnv = releaseReadyEnv({ closeIssues: false });
    try {
      const calls: any[] = [];
      await assert.rejects(
        new PhaseReleaseUseCase({
          definitionRepository: openEnv.defRepo,
          checkpointRepository: openEnv.checkpointRepo,
          gitGateway: openEnv.git,
          githubGateway: openEnv.github,
          milestoneRelease: makeRunner(calls),
          now: fixedNow()
        }).execute({ phaseId: 'phase-593', workspaceDir: openEnv.dir }),
        (err: any) => {
          assert.ok(err instanceof PhaseOrchestrationError);
          assert.strictEqual(err.code, 'release_issues_open');
          assert.match(err.message, /#593/);
          return true;
        }
      );
      assert.strictEqual(calls.length, 0, 'release runner must not run');
    } finally {
      openEnv.cleanup();
    }

    // open non-umbrella milestone issue
    const outsideEnv = releaseReadyEnv();
    try {
      const extra = {
        repo: 'ajxcodes/agyloop',
        number: 599,
        title: 'other milestone issue',
        body: '',
        state: 'OPEN',
        labels: [],
        comments: [],
        milestone: { title: 'Phase 593: Smoke' }
      };
      outsideEnv.github.issuesByNumber[599] = extra;
      outsideEnv.github.listMilestoneIssuesMap['Phase 593: Smoke'].push(extra);
      const calls: any[] = [];
      await assert.rejects(
        new PhaseReleaseUseCase({
          definitionRepository: outsideEnv.defRepo,
          checkpointRepository: outsideEnv.checkpointRepo,
          gitGateway: outsideEnv.git,
          githubGateway: outsideEnv.github,
          milestoneRelease: makeRunner(calls),
          now: fixedNow()
        }).execute({ phaseId: 'phase-593', workspaceDir: outsideEnv.dir }),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'release_issues_open' && /#599/.test(err.message)
      );
      assert.strictEqual(calls.length, 0);
    } finally {
      outsideEnv.cleanup();
    }

    // only umbrella/excluded remain open -> release proceeds
    const readyRaw = makePhaseDefinition({ excludedIssues: [595] });
    const readyEnv = releaseReadyEnv({ definition: readyRaw });
    try {
      const excluded = {
        repo: 'ajxcodes/agyloop',
        number: 595,
        title: 'excluded',
        body: '',
        state: 'OPEN',
        labels: [],
        comments: [],
        milestone: { title: 'Phase 593: Smoke' }
      };
      readyEnv.github.issuesByNumber[595] = excluded;
      readyEnv.github.listMilestoneIssuesMap['Phase 593: Smoke'].push(excluded);
      const calls: any[] = [];
      const result = await new PhaseReleaseUseCase({
        definitionRepository: readyEnv.defRepo,
        checkpointRepository: readyEnv.checkpointRepo,
        gitGateway: readyEnv.git,
        githubGateway: readyEnv.github,
        milestoneRelease: makeRunner(calls),
        now: fixedNow()
      }).execute({ phaseId: 'phase-593', workspaceDir: readyEnv.dir });
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(result.checkpoint.release.status, 'PR_OPEN');
      assert.strictEqual(result.checkpoint.release.prNumber, 801);
    } finally {
      readyEnv.cleanup();
    }

    // missing umbrella issue is named and no release call occurs
    const missingEnv = releaseReadyEnv();
    try {
      missingEnv.github.strictFailsFor.push(590);
      const calls: any[] = [];
      await assert.rejects(
        new PhaseReleaseUseCase({
          definitionRepository: missingEnv.defRepo,
          checkpointRepository: missingEnv.checkpointRepo,
          gitGateway: missingEnv.git,
          githubGateway: missingEnv.github,
          milestoneRelease: makeRunner(calls),
          now: fixedNow()
        }).execute({ phaseId: 'phase-593', workspaceDir: missingEnv.dir }),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'issue_missing' && /590/.test(err.message)
      );
      assert.strictEqual(calls.length, 0);
    } finally {
      missingEnv.cleanup();
    }

    // missing umbrella capability is named and no release call occurs
    const capabilityEnv = releaseReadyEnv();
    try {
      (capabilityEnv.github as any).fetchIssueStrict = undefined;
      const calls: any[] = [];
      await assert.rejects(
        new PhaseReleaseUseCase({
          definitionRepository: capabilityEnv.defRepo,
          checkpointRepository: capabilityEnv.checkpointRepo,
          gitGateway: capabilityEnv.git,
          githubGateway: capabilityEnv.github,
          milestoneRelease: makeRunner(calls),
          now: fixedNow()
        }).execute({ phaseId: 'phase-593', workspaceDir: capabilityEnv.dir }),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'capability_missing'
      );
      assert.strictEqual(calls.length, 0);
    } finally {
      capabilityEnv.cleanup();
    }
  });

  test('PH-REL-2 enforces expected release label and refuses mismatch before PR or label writes', async () => {
    // MilestoneReleaseUseCase itself checks the expected label before any label/PR write.
    const { FakeGitHubGateway } = require('../helpers/fakes/github-gateway.ts');
    const gateway = new FakeGitHubGateway({ labelExistsMap: {}, createdPullRequest: releasePrFixture() });
    const worktreeManager = {
      resolveBaseBranch: async () => 'phase/593-smoke',
      getCommitsBetween: async () => ['fix: patch release change']
    };
    const useCase = new MilestoneReleaseUseCase(worktreeManager, gateway, undefined, undefined);
    await assert.rejects(
      useCase.execute({
        phaseBranch: 'phase/593-smoke',
        baseBranch: 'main',
        workspaceDir: process.cwd(),
        expectedReleaseLabel: 'release:minor'
      }),
      (err: any) => {
        assert.ok(err instanceof MilestoneReleaseError);
        assert.match(err.message, /release:minor/);
        assert.match(err.message, /release:patch/);
        assert.match(err.message, /No release label or pull request was created/);
        return true;
      }
    );
    assert.strictEqual(gateway.calls.labelExists.length, 0);
    assert.strictEqual(gateway.calls.createLabel.length, 0);
    assert.strictEqual(gateway.calls.createPullRequest.length, 0);
    assert.strictEqual(gateway.calls.applyLabels.length, 0);

    // PhaseReleaseUseCase expected label mismatch refuses before PR write.
    const mismatchEnv = releaseReadyEnv();
    try {
      const calls: any[] = [];
      await assert.rejects(
        new PhaseReleaseUseCase({
          definitionRepository: mismatchEnv.defRepo,
          checkpointRepository: mismatchEnv.checkpointRepo,
          gitGateway: mismatchEnv.git,
          githubGateway: mismatchEnv.github,
          milestoneRelease: makeRunner(calls, { releaseLabel: 'release:minor' }),
          now: fixedNow()
        }).execute({ phaseId: 'phase-593', workspaceDir: mismatchEnv.dir }),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'release_label_mismatch'
      );
      assert.strictEqual(mismatchEnv.github.calls.createPullRequest.length, 0);
      assert.strictEqual(mismatchEnv.github.calls.applyLabels.length, 0);
      assert.strictEqual(mismatchEnv.github.calls.createLabel.length, 0);
    } finally {
      mismatchEnv.cleanup();
    }

    // matching label records PR/head/label; rerun reuses the same PR idempotently
    const okEnv = releaseReadyEnv();
    try {
      const calls: any[] = [];
      const runner = makeRunner(calls);
      const uc = new PhaseReleaseUseCase({
        definitionRepository: okEnv.defRepo,
        checkpointRepository: okEnv.checkpointRepo,
        gitGateway: okEnv.git,
        githubGateway: okEnv.github,
        milestoneRelease: runner,
        now: fixedNow()
      });
      const first = await uc.execute({ phaseId: 'phase-593', workspaceDir: okEnv.dir });
      assert.strictEqual(first.checkpoint.release.prNumber, 801);
      assert.strictEqual(first.checkpoint.release.headSha, 'release-sha');
      assert.strictEqual(first.checkpoint.release.label, 'release:patch');
      assert.strictEqual(calls[calls.length - 1].expectedReleaseLabel, 'release:patch');
      const second = await uc.execute({ phaseId: 'phase-593', workspaceDir: okEnv.dir });
      assert.strictEqual(second.checkpoint.release.prNumber, 801);
      assert.strictEqual(calls.length, 2);
    } finally {
      okEnv.cleanup();
    }

    // dry-run: no label/PR writes, wouldWrite declared, checkpoint unchanged
    const dryEnv = releaseReadyEnv();
    try {
      const calls: any[] = [];
      const before = fs.readFileSync(dryEnv.checkpointRepo.getCheckpointPath('phase-593'), 'utf8');
      const result = await new PhaseReleaseUseCase({
        definitionRepository: dryEnv.defRepo,
        checkpointRepository: dryEnv.checkpointRepo,
        gitGateway: dryEnv.git,
        githubGateway: dryEnv.github,
        milestoneRelease: makeRunner(calls),
        now: fixedNow()
      }).execute({ phaseId: 'phase-593', workspaceDir: dryEnv.dir, dryRun: true });
      assert.strictEqual(result.dryRun, true);
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].dryRun, true);
      assert.ok(result.wouldWrite.some((line: string) => line.includes('release PR')));
      assert.strictEqual(fs.readFileSync(dryEnv.checkpointRepo.getCheckpointPath('phase-593'), 'utf8'), before);
    } finally {
      dryEnv.cleanup();
    }
  });

  test('PH-REL-3 verifies target version and tag policy without moving or deleting tags', async () => {
    // version matches, optional tag absent
    const okEnv = verifyEnv();
    try {
      const res = await verifyAt(okEnv);
      assert.strictEqual(res.checkpoint.release.status, 'VERIFIED');
      assert.strictEqual(res.checkpoint.release.verifiedVersion, '0.1.0');
      assert.strictEqual(res.checkpoint.release.tagName, null);
      assert.ok(res.checkpoint.release.verificationEvidence.includes('tag skipped (optional)'));
    } finally {
      okEnv.cleanup();
    }

    // tag present pointing to base with matching version
    const tagEnv = verifyEnv();
    try {
      tagEnv.git.tagStates['v0.1.0'] = { localSha: 'tag-sha', remoteSha: 'tag-sha' };
      tagEnv.git.ancestors.add('tag-sha->release-merge');
      tagEnv.git.files['tag-sha:package.json'] = '{"version":"0.1.0"}\n';
      const res = await verifyAt(tagEnv);
      assert.strictEqual(res.checkpoint.release.status, 'VERIFIED');
      assert.strictEqual(res.checkpoint.release.tagName, 'v0.1.0');
      assert.strictEqual(res.checkpoint.release.tagSha, 'tag-sha');
    } finally {
      tagEnv.cleanup();
    }

    // target version mismatch
    const versionEnv = verifyEnv({ packageJson: '{"version":"9.9.9"}\n' });
    try {
      await assert.rejects(
        verifyAt(versionEnv),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'release_version_mismatch'
      );
      const cp = versionEnv.checkpointRepo.load('phase-593')!;
      assert.strictEqual(cp.release.status !== 'VERIFIED', true);
      assert.strictEqual(cp.stop!.code, 'release_version_mismatch');
    } finally {
      versionEnv.cleanup();
    }

    // required tag absent waits until tag_timeout
    const requiredRaw = makePhaseDefinition();
    requiredRaw.release.tagPolicy = 'required';
    const requiredEnv = verifyEnv({ definition: requiredRaw });
    try {
      const first = await verifyAt(requiredEnv, undefined, { now: '2026-12-23T01:00:00.000Z' });
      assert.strictEqual(first.awaitingTag, true);
      assert.ok(first.retryAfterSeconds! > 0);
      const cp = requiredEnv.checkpointRepo.load('phase-593')!;
      assert.strictEqual(cp.release.tagObservedAt, '2026-12-23T01:00:00.000Z');
      assert.notStrictEqual(cp.release.status, 'VERIFIED');
      await assert.rejects(
        verifyAt(requiredEnv, undefined, { now: '2026-12-23T01:16:00.000Z' }),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'tag_timeout'
      );
    } finally {
      requiredEnv.cleanup();
    }

    // local/remote mismatch
    const localRemoteEnv = verifyEnv();
    try {
      localRemoteEnv.git.tagStates['v0.1.0'] = { localSha: 'a', remoteSha: 'b' };
      await assert.rejects(
        verifyAt(localRemoteEnv),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'tag_mismatch'
      );
    } finally {
      localRemoteEnv.cleanup();
    }

    // wrong tag commit (not on base)
    const wrongCommitEnv = verifyEnv();
    try {
      wrongCommitEnv.git.tagStates['v0.1.0'] = { localSha: 'bad-sha', remoteSha: 'bad-sha' };
      await assert.rejects(
        verifyAt(wrongCommitEnv),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'tag_mismatch'
      );
    } finally {
      wrongCommitEnv.cleanup();
    }

    // wrong version at tag
    const wrongVersionEnv = verifyEnv();
    try {
      wrongVersionEnv.git.tagStates['v0.1.0'] = { localSha: 'tag-sha', remoteSha: 'tag-sha' };
      wrongVersionEnv.git.ancestors.add('tag-sha->release-merge');
      wrongVersionEnv.git.files['tag-sha:package.json'] = '{"version":"0.2.0"}\n';
      await assert.rejects(
        verifyAt(wrongVersionEnv),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'tag_mismatch'
      );
    } finally {
      wrongVersionEnv.cleanup();
    }

    // forbidden tag present -> unexpected_tag
    const forbiddenRaw = makePhaseDefinition();
    forbiddenRaw.release.tagPolicy = 'forbidden';
    const forbiddenEnv = verifyEnv({ definition: forbiddenRaw });
    try {
      forbiddenEnv.git.tagStates['v0.1.0'] = { localSha: 'tag-sha', remoteSha: 'tag-sha' };
      await assert.rejects(
        verifyAt(forbiddenEnv),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'unexpected_tag'
      );
    } finally {
      forbiddenEnv.cleanup();
    }
  });

  test('PH-REL-4 records release verification evidence and stops on verification failure', async () => {
    const raw = makePhaseDefinition();
    raw.release.verifyCommand = 'echo verified-ok';
    raw.release.verifyTimeoutSeconds = 10;

    // success: evidence redacted
    const okEnv = verifyEnv({ definition: raw });
    try {
      const executor = new FakeCommandExecutor({
        handler: () => ({
          exitCode: 0,
          stdout: 'verified ok ghp_abcdefghijklmnopqrstuvwxyz0123456789'
        })
      });
      const res = await verifyAt(okEnv, executor);
      assert.strictEqual(res.checkpoint.release.status, 'VERIFIED');
      assert.ok(res.checkpoint.release.verificationEvidence.includes('[REDACTED]'));
      assert.ok(!res.checkpoint.release.verificationEvidence.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789'));
      assert.strictEqual(executor.executedCommands.length, 1);
      assert.strictEqual(executor.executedOptions[0]!.timeoutMs, 10000);
    } finally {
      okEnv.cleanup();
    }

    // nonzero exit fails and does not mark verified/complete
    const failEnv = verifyEnv({ definition: raw });
    try {
      const executor = new FakeCommandExecutor({
        handler: () => ({ exitCode: 1, stderr: 'verify failed token=supersecretvalue' })
      });
      await assert.rejects(
        verifyAt(failEnv, executor),
        (err: any) => {
          assert.ok(err instanceof PhaseOrchestrationError);
          assert.strictEqual(err.code, 'release_verification_failed');
          assert.ok(!err.message.includes('supersecretvalue'));
          return true;
        }
      );
      const cp = failEnv.checkpointRepo.load('phase-593')!;
      assert.notStrictEqual(cp.release.status, 'VERIFIED');
      assert.strictEqual(cp.currentStep, 'BLOCKED');
      assert.strictEqual(cp.stop!.code, 'release_verification_failed');
    } finally {
      failEnv.cleanup();
    }

    // timeout fails as well
    const timeoutEnv = verifyEnv({ definition: raw });
    try {
      const executor = new FakeCommandExecutor({
        handler: () => ({ exitCode: 1, timedOut: true, stdout: 'hung' })
      });
      await assert.rejects(
        verifyAt(timeoutEnv, executor),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'release_verification_failed'
      );
    } finally {
      timeoutEnv.cleanup();
    }

    // dry-run skips command execution and reports would-run
    const dryEnv = verifyEnv({ definition: raw });
    try {
      const executor = new FakeCommandExecutor({ handler: () => ({ exitCode: 0, stdout: 'should not run' }) });
      const before = fs.readFileSync(dryEnv.checkpointRepo.getCheckpointPath('phase-593'), 'utf8');
      const res = await verifyAt(dryEnv, executor, { dryRun: true });
      assert.strictEqual(res.dryRun, true);
      assert.strictEqual(executor.executedCommands.length, 0);
      assert.ok(res.wouldWrite.some((line: string) => line.includes('verify command')));
      assert.strictEqual(fs.readFileSync(dryEnv.checkpointRepo.getCheckpointPath('phase-593'), 'utf8'), before);
    } finally {
      dryEnv.cleanup();
    }
  });

  test('PH-REL-5 release PR check waits persist one start timestamp across repeated polls and time out', async () => {
    const env = createPhaseEnvironment({
      definition: makePhaseDefinition(),
      seedCheckpoint: true,
      checkpointOverrides: {
        currentStep: 'RELEASE_CHECKS',
        currentIssueIndex: 1,
        issues: [{ status: 'SYNCED', prNumber: 701, mergeCommit: 'mc-593', headSha: 'sha-593' }],
        release: {
          status: 'PR_OPEN',
          prNumber: 801,
          prUrl: 'https://github.com/example/repo/pull/801',
          headSha: 'release-sha',
          mergeCommit: null,
          label: 'release:patch',
          targetVersion: '0.1.0',
          tagName: null,
          tagSha: null,
          verifiedVersion: null,
          verificationEvidence: null,
          tagObservedAt: null,
          checksStartedAt: null,
          stopReason: null
        }
      }
    });
    try {
      env.github.pullRequestsByNumber[801] = releasePrFixture();
      env.github.checkStatuses = {
        801: [{ name: 'ci', state: 'PENDING', bucket: 'pending' }]
      };
      const poll = (iso: string) =>
        new PhaseNextUseCase({
          definitionRepository: env.defRepo,
          checkpointRepository: env.checkpointRepo,
          gitGateway: env.git,
          githubGateway: env.github,
          issueReader: env.issueReader,
          now: () => new Date(iso)
        }).execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      const t0 = '2026-12-23T01:00:00.000Z';
      for (const offset of [0, 30, 60, 90]) {
        const iso = new Date(Date.parse(t0) + offset * 1000).toISOString();
        const res = await poll(iso);
        assert.strictEqual(res.actionType, 'await_checks', `offset ${offset}`);
        assert.strictEqual(res.step, 'RELEASE_CHECKS');
        assert.ok(res.retryAfterSeconds! > 0 && res.retryAfterSeconds! <= 30);
        const cp = env.checkpointRepo.load('phase-593')!;
        assert.strictEqual(cp.release.status, 'CHECKS_PENDING');
        assert.strictEqual(cp.release.checksStartedAt, t0, 'wait start must not reset on each poll');
      }
      const timedOut = await poll('2026-12-23T01:16:00.000Z');
      assert.strictEqual(timedOut.actionType, 'blocked');
      assert.strictEqual(timedOut.stop!.code, 'checks_timeout');
      assert.strictEqual(timedOut.step, 'BLOCKED');
      assert.strictEqual(env.github.mergedCalls.length, 0);
      const cp = env.checkpointRepo.load('phase-593')!;
      assert.strictEqual(cp.stop!.code, 'checks_timeout');
      assert.strictEqual(cp.currentStep, 'BLOCKED');
    } finally {
      env.cleanup();
    }
  });

  test('PH-REL-6 release PR no-checks grace persists across polls then stops with release_checks_failed', async () => {
    const env = createPhaseEnvironment({
      definition: makePhaseDefinition(),
      seedCheckpoint: true,
      checkpointOverrides: {
        currentStep: 'RELEASE_CHECKS',
        currentIssueIndex: 1,
        issues: [{ status: 'SYNCED', prNumber: 701, mergeCommit: 'mc-593', headSha: 'sha-593' }],
        release: {
          status: 'PR_OPEN',
          prNumber: 801,
          prUrl: 'https://github.com/example/repo/pull/801',
          headSha: 'release-sha',
          mergeCommit: null,
          label: 'release:patch',
          targetVersion: '0.1.0',
          tagName: null,
          tagSha: null,
          verifiedVersion: null,
          verificationEvidence: null,
          tagObservedAt: null,
          checksStartedAt: null,
          stopReason: null
        }
      }
    });
    try {
      env.github.pullRequestsByNumber[801] = releasePrFixture();
      env.github.checkStatuses = { 801: [] };
      const poll = (iso: string) =>
        new PhaseNextUseCase({
          definitionRepository: env.defRepo,
          checkpointRepository: env.checkpointRepo,
          gitGateway: env.git,
          githubGateway: env.github,
          issueReader: env.issueReader,
          now: () => new Date(iso)
        }).execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      const t0 = '2026-12-23T01:00:00.000Z';
      const first = await poll(t0);
      assert.strictEqual(first.actionType, 'await_checks');
      assert.strictEqual(first.step, 'RELEASE_CHECKS');
      let cp = env.checkpointRepo.load('phase-593')!;
      assert.strictEqual(cp.release.checksStartedAt, t0);
      assert.strictEqual(cp.release.status, 'CHECKS_PENDING');

      const stillWaiting = await poll('2026-12-23T01:00:20.000Z');
      assert.strictEqual(stillWaiting.actionType, 'await_checks');
      cp = env.checkpointRepo.load('phase-593')!;
      assert.strictEqual(cp.release.checksStartedAt, t0, 'no-checks grace start must persist');

      const stopped = await poll('2026-12-23T01:00:31.000Z');
      assert.strictEqual(stopped.actionType, 'blocked');
      assert.strictEqual(stopped.stop!.code, 'release_checks_failed');
      assert.strictEqual(env.github.mergedCalls.length, 0);
      cp = env.checkpointRepo.load('phase-593')!;
      assert.strictEqual(cp.stop!.code, 'release_checks_failed');
    } finally {
      env.cleanup();
    }
  });

  test('PH-REL-7 merge-release awaits pending release checks without a terminal stop and enforces timeout/no-checks grace', async () => {
    const baseRelease = {
      status: 'CHECKS_PASSED',
      prNumber: 801,
      prUrl: 'https://github.com/example/repo/pull/801',
      headSha: 'release-sha',
      mergeCommit: null,
      label: 'release:patch',
      targetVersion: '0.1.0',
      tagName: null,
      tagSha: null,
      verifiedVersion: null,
      verificationEvidence: null,
      tagObservedAt: null,
      checksStartedAt: null,
      stopReason: null
    };
    const makeMergeReleaseEnv = (checkStatuses: Record<number, any[]>) => {
      const env = createPhaseEnvironment({
        definition: makePhaseDefinition(),
        seedCheckpoint: true,
        checkpointOverrides: {
          currentStep: 'RELEASE_MERGE',
          currentIssueIndex: 1,
          issues: [{ status: 'SYNCED', prNumber: 701, mergeCommit: 'mc-593', headSha: 'sha-593' }],
          release: baseRelease
        }
      });
      env.github.pullRequestsByNumber[801] = releasePrFixture();
      env.github.checkStatuses = checkStatuses;
      return env;
    };
    const runMergeRelease = (env: any, iso: string) =>
      new PhaseMergeReleaseUseCase({
        definitionRepository: env.defRepo,
        checkpointRepository: env.checkpointRepo,
        githubGateway: env.github,
        now: () => new Date(iso)
      }).execute({ phaseId: 'phase-593', workspaceDir: env.dir });

    const pendingEnv = makeMergeReleaseEnv({
      801: [{ name: 'ci', state: 'PENDING', bucket: 'pending' }]
    });
    try {
      const t0 = '2026-12-23T01:00:00.000Z';
      for (const offset of [0, 30, 60, 90]) {
        const iso = new Date(Date.parse(t0) + offset * 1000).toISOString();
        await assert.rejects(
          runMergeRelease(pendingEnv, iso),
          (err: any) => {
            assert.ok(err instanceof PhaseOrchestrationError);
            assert.strictEqual(err.code, 'checks_pending');
            return true;
          }
        );
        const cp = pendingEnv.checkpointRepo.load('phase-593')!;
        assert.strictEqual(cp.stop, null, 'pending release checks must not persist a terminal stop');
        assert.strictEqual(cp.release.status, 'CHECKS_PENDING');
        assert.strictEqual(cp.release.checksStartedAt, t0);
        assert.strictEqual(cp.currentStep, 'RELEASE_CHECKS');
        assert.strictEqual(pendingEnv.github.mergedCalls.length, 0);
      }
      await assert.rejects(
        runMergeRelease(pendingEnv, '2026-12-23T01:16:00.000Z'),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'checks_timeout'
      );
      const timedOut = pendingEnv.checkpointRepo.load('phase-593')!;
      assert.strictEqual(timedOut.stop!.code, 'checks_timeout');
      assert.strictEqual(timedOut.currentStep, 'BLOCKED');
      assert.strictEqual(pendingEnv.github.mergedCalls.length, 0);
    } finally {
      pendingEnv.cleanup();
    }

    const noChecksEnv = makeMergeReleaseEnv({ 801: [] });
    try {
      const t0 = '2026-12-23T01:00:00.000Z';
      await assert.rejects(
        runMergeRelease(noChecksEnv, t0),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'checks_pending'
      );
      let cp = noChecksEnv.checkpointRepo.load('phase-593')!;
      assert.strictEqual(cp.stop, null);
      assert.strictEqual(cp.release.status, 'CHECKS_PENDING');
      assert.strictEqual(cp.release.checksStartedAt, t0);
      await assert.rejects(
        runMergeRelease(noChecksEnv, '2026-12-23T01:00:20.000Z'),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'checks_pending'
      );
      cp = noChecksEnv.checkpointRepo.load('phase-593')!;
      assert.strictEqual(cp.release.checksStartedAt, t0, 'no-checks grace start must persist across polls');
      await assert.rejects(
        runMergeRelease(noChecksEnv, '2026-12-23T01:00:31.000Z'),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'release_checks_failed'
      );
      cp = noChecksEnv.checkpointRepo.load('phase-593')!;
      assert.strictEqual(cp.stop!.code, 'release_checks_failed');
      assert.strictEqual(noChecksEnv.github.mergedCalls.length, 0);
    } finally {
      noChecksEnv.cleanup();
    }
  });

  test('PH-REL-8 verify-release with zero post-release checks posts the final summary before COMPLETE', async () => {
    const raw = makePhaseDefinition();
    raw.postRelease = { checks: [] };
    raw.reporting = { updateUmbrella: true, redactPatterns: [] };
    const env = verifyEnv({ definition: raw });
    try {
      const uc = new PhaseVerifyReleaseUseCase({
        definitionRepository: env.defRepo,
        checkpointRepository: env.checkpointRepo,
        gitGateway: env.git,
        commandExecutor: new FakeCommandExecutor(),
        githubGateway: env.github,
        now: fixedNow()
      });
      const first = await uc.execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(first.checkpoint.currentStep, 'COMPLETE');
      assert.strictEqual(first.checkpoint.reporting.finalSummaryPosted, true);
      const summaryPosts = env.github.postedComments.filter((c: any) =>
        c.comment.includes('<!-- codeloop-phase-summary:phase-593 -->')
      );
      assert.strictEqual(summaryPosts.length, 1);
      assert.ok(summaryPosts[0].comment.includes('Release: VERIFIED'));
      const saved = env.checkpointRepo.load('phase-593')!;
      assert.strictEqual(saved.currentStep, 'COMPLETE');
      assert.strictEqual(saved.reporting.finalSummaryPosted, true);

      const second = await uc.execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(second.checkpoint.currentStep, 'COMPLETE');
      assert.strictEqual(
        env.github.postedComments.filter((c: any) =>
          c.comment.includes('<!-- codeloop-phase-summary:phase-593 -->')
        ).length,
        1,
        'final summary must not duplicate on re-verification'
      );
    } finally {
      env.cleanup();
    }
  });

  test('PH-REL-9 release PR URLs are redacted before checkpoint save', async () => {
    const raw = makePhaseDefinition();
    raw.reporting = { updateUmbrella: true, redactPatterns: ['secret-host\\.example'] };
    const env = releaseReadyEnv({ definition: raw });
    try {
      const calls: any[] = [];
      const runner = makeRunner(calls, {
        pullRequest: releasePrFixture({
          labels: ['release:patch'],
          url: 'https://secret-host.example/repo/pull/801'
        })
      });
      const res = await new PhaseReleaseUseCase({
        definitionRepository: env.defRepo,
        checkpointRepository: env.checkpointRepo,
        gitGateway: env.git,
        githubGateway: env.github,
        milestoneRelease: runner,
        now: fixedNow()
      }).execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.ok(!res.checkpoint.release.prUrl!.includes('secret-host.example'));
      assert.ok(res.checkpoint.release.prUrl!.includes('[REDACTED]'));
      const saved = env.checkpointRepo.load('phase-593')!;
      assert.ok(!saved.release.prUrl!.includes('secret-host.example'));
      assert.ok(saved.release.prUrl!.includes('[REDACTED]'));
      assert.ok(!JSON.stringify(saved).includes('secret-host.example'));
      assert.ok(!res.message.includes('secret-host.example'));
    } finally {
      env.cleanup();
    }
  });
});
