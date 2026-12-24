const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  InitPhaseUseCase,
  PhasePromptUseCase,
  PhaseNextUseCase,
  PhaseMergeUseCase,
  PhaseSyncUseCase,
  PhaseReleaseUseCase,
  PhaseVerifyReleaseUseCase,
  PhasePostReleaseUseCase,
  PhaseRecordCheckUseCase,
  PhaseResetUseCase,
  PhaseResumeUseCase,
  PhaseStatusUseCase
} = require('../../dist/application');
const { PhaseOrchestrationError } = require('../../dist/domain');
const { FakeCommandExecutor } = require('../helpers/fakes/command-executor.ts');
const { makePhaseDefinition, seedPhaseCheckpoint } = require('../helpers/phase-fixtures.ts');
const {
  createPhaseEnvironment,
  makeStateSnapshot,
  makePhaseDirective,
  phaseWorkspaceHash
} = (() => {
  const app = require('../helpers/phase-app.ts');
  const fixtures = require('../helpers/phase-fixtures.ts');
  return { ...app, phaseWorkspaceHash: fixtures.phaseWorkspaceHash };
})();

function treeHash(root: string): string {
  if (!fs.existsSync(root)) return 'absent';
  const lines: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a: any, b: any) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else lines.push(`${path.relative(root, full)} ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`);
    }
  };
  walk(root);
  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
}

function fixedNow() {
  return () => new Date('2026-12-23T01:00:00.000Z');
}

function instrumentCheckpoint(env: any) {
  const counters = { save: 0, reset: 0 };
  const originalSave = env.checkpointRepo.save.bind(env.checkpointRepo);
  const originalReset = env.checkpointRepo.reset.bind(env.checkpointRepo);
  env.checkpointRepo.save = (cp: any) => {
    counters.save += 1;
    return originalSave(cp);
  };
  env.checkpointRepo.reset = (id: string) => {
    counters.reset += 1;
    return originalReset(id);
  };
  return counters;
}

function seedTaskFile(env: any, issue = 593) {
  fs.mkdirSync(path.join(env.dir, '.agyloop', 'tasks'), { recursive: true });
  const p = path.join(env.dir, '.agyloop', 'tasks', `${issue}.json`);
  fs.writeFileSync(p, `{"issue":${issue},"currentStage":"IMPLEMENT"}\n`);
  return p;
}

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

describe('Phase dry-run and corrupted state', () => {
  test('PH-DRY-1 dry-run performs zero writes across init, next, merge, sync, release, verify, post-release, record-check, reset and resume', async () => {
    // init
    {
      const env = createPhaseEnvironment();
      try {
        const counters = instrumentCheckpoint(env);
        const before = treeHash(env.dir);
        const res = await new InitPhaseUseCase({
          definitionRepository: env.defRepo,
          checkpointRepository: env.checkpointRepo,
          gitGateway: env.git,
          githubGateway: env.github,
          now: fixedNow()
        }).execute({ argument: 'phase-593', workspaceDir: env.dir, dryRun: true });
        assert.strictEqual(res.dryRun, true);
        assert.ok(res.wouldWrite.length > 0);
        assert.strictEqual(counters.save, 0);
        assert.strictEqual(env.git.calls.ensure.length, 1);
        assert.strictEqual(env.git.calls.ensure[0].dryRun, true);
        assert.ok(!env.git.current.includes('phase/593-smoke') || env.git.branches.length === 1);
        assert.strictEqual(treeHash(env.dir), before);
      } finally {
        env.cleanup();
      }
    }

    // prompt --out
    {
      const env = createPhaseEnvironment();
      try {
        const before = treeHash(env.dir);
        const outPath = path.join(env.dir, 'rendered.md');
        const res = await new PhasePromptUseCase({
          definitionRepository: env.defRepo,
          checkpointRepository: env.checkpointRepo,
          now: fixedNow()
        }).execute({ argument: 'phase-593', workspaceDir: env.dir, dryRun: true, outPath });
        assert.strictEqual(res.dryRun, true);
        assert.ok(fs.existsSync(outPath) === false);
        assert.ok(res.wouldWrite[0].includes('rendered.md'));
        assert.strictEqual(treeHash(env.dir), before);
      } finally {
        env.cleanup();
      }
    }

    // next + merge
    {
      const env = createPhaseEnvironment({
        seedCheckpoint: true,
        checkpointOverrides: { currentStep: 'MERGE', issues: [{ status: 'CHECKS_PASSED', prNumber: 701, headSha: 'sha-593', checksResult: 'passed' }] }
      });
      try {
        const counters = instrumentCheckpoint(env);
        const taskPath = seedTaskFile(env);
        const taskBytes = fs.readFileSync(taskPath);
        const before = treeHash(env.dir);
        env.issueReader.snapshots[593] = makeStateSnapshot(593, 'COMPLETED');
        env.issueReader.directives[593] = makePhaseDirective({ currentStage: 'COMPLETED', nextStage: 'COMPLETED', actionType: 'completed' });
        env.github.pullRequestList = [prFixture()];
        env.github.checkStatuses = { 701: [{ name: 'ci', state: 'SUCCESS', bucket: 'pass' }] };
        const next = await new PhaseNextUseCase({
          definitionRepository: env.defRepo,
          checkpointRepository: env.checkpointRepo,
          gitGateway: env.git,
          githubGateway: env.github,
          issueReader: env.issueReader,
          now: fixedNow()
        }).execute({ phaseId: 'phase-593', workspaceDir: env.dir, dryRun: true });
        assert.strictEqual(next.dryRun, true);
        assert.ok(next.wouldWrite.length > 0);
        const merged = await new PhaseMergeUseCase({
          definitionRepository: env.defRepo,
          checkpointRepository: env.checkpointRepo,
          githubGateway: env.github,
          issueReader: env.issueReader,
          now: fixedNow()
        }).execute({ phaseId: 'phase-593', workspaceDir: env.dir, dryRun: true });
        assert.strictEqual(merged.dryRun, true);
        assert.ok(merged.wouldWrite.length > 0);
        assert.strictEqual(env.github.mergedCalls.length, 0);
        assert.strictEqual(counters.save, 0);
        assert.deepStrictEqual(fs.readFileSync(taskPath), taskBytes);
        assert.strictEqual(treeHash(env.dir), before);
      } finally {
        env.cleanup();
      }
    }

    // sync
    {
      const env = createPhaseEnvironment({
        seedCheckpoint: true,
        checkpointOverrides: {
          currentStep: 'SYNC',
          issues: [{ status: 'MERGED', prNumber: 701, mergeCommit: 'mc-593', headSha: 'sha-593' }]
        }
      });
      try {
        const counters = instrumentCheckpoint(env);
        const before = treeHash(env.dir);
        env.github.pullRequestList = [prFixture({ state: 'MERGED', merged: true, mergeCommitSha: 'mc-593' })];
        let syncCalls = 0;
        const res = await new PhaseSyncUseCase({
          definitionRepository: env.defRepo,
          checkpointRepository: env.checkpointRepo,
          gitGateway: env.git,
          githubGateway: env.github,
          syncRunner: { execute: async () => { syncCalls += 1; return { success: true, message: 'ok' }; } },
          now: fixedNow()
        }).execute({ phaseId: 'phase-593', workspaceDir: env.dir, dryRun: true });
        assert.strictEqual(res.dryRun, true);
        assert.ok(res.wouldWrite.length > 0);
        assert.strictEqual(syncCalls, 0);
        assert.strictEqual(env.git.calls.ff.length, 1);
        assert.strictEqual(env.git.calls.ff[0].dryRun, true);
        assert.strictEqual(env.github.closedIssues.length, 0);
        assert.strictEqual(env.github.postedComments.length, 0);
        assert.strictEqual(counters.save, 0);
        assert.strictEqual(treeHash(env.dir), before);
      } finally {
        env.cleanup();
      }
    }

    // release
    {
      const raw = makePhaseDefinition();
      raw.release.preBumpCommand = 'echo prebump';
      const env = createPhaseEnvironment({
        definition: raw,
        seedCheckpoint: true,
        checkpointOverrides: {
          currentStep: 'RELEASE',
          currentIssueIndex: 1,
          issues: [{ status: 'SYNCED', prNumber: 701, mergeCommit: 'mc-593' }]
        }
      });
      try {
        env.github.issuesByNumber[593].state = 'CLOSED';
        const counters = instrumentCheckpoint(env);
        const before = treeHash(env.dir);
        let releaseCalls = 0;
        const executor = new FakeCommandExecutor();
        const res = await new PhaseReleaseUseCase({
          definitionRepository: env.defRepo,
          checkpointRepository: env.checkpointRepo,
          gitGateway: env.git,
          githubGateway: env.github,
          commandExecutor: executor,
          milestoneRelease: {
            execute: async (params: any) => {
              releaseCalls += 1;
              assert.strictEqual(params.dryRun, true);
              return {
                success: true,
                phaseBranch: 'phase/593-smoke',
                baseBranch: 'main',
                dryRun: true,
                message: 'prepared',
                evaluation: { releaseLabel: 'release:patch' }
              };
            }
          },
          now: fixedNow()
        }).execute({ phaseId: 'phase-593', workspaceDir: env.dir, dryRun: true });
        assert.strictEqual(res.dryRun, true);
        assert.strictEqual(releaseCalls, 1);
        assert.strictEqual(executor.executedCommands.length, 0, 'pre-bump must not run in dry-run');
        assert.ok(res.wouldWrite.some((line: string) => line.includes('pre-bump')));
        assert.strictEqual(env.github.calls.createPullRequest.length, 0);
        assert.strictEqual(counters.save, 0);
        assert.strictEqual(treeHash(env.dir), before);
      } finally {
        env.cleanup();
      }
    }

    // verify-release
    {
      const raw = makePhaseDefinition();
      raw.release.verifyCommand = 'echo verify';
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
            headSha: 'rel-sha',
            mergeCommit: 'rel-merge',
            label: 'release:patch',
            targetVersion: '0.1.0',
            tagName: null,
            tagSha: null,
            verifiedVersion: null,
            verificationEvidence: null,
            tagObservedAt: null,
            stopReason: null
          }
        }
      });
      try {
        env.git.files['package.json'] = '{"version":"0.1.0"}\n';
        const counters = instrumentCheckpoint(env);
        const before = treeHash(env.dir);
        const executor = new FakeCommandExecutor();
        const res = await new PhaseVerifyReleaseUseCase({
          definitionRepository: env.defRepo,
          checkpointRepository: env.checkpointRepo,
          gitGateway: env.git,
          commandExecutor: executor,
          now: fixedNow()
        }).execute({ phaseId: 'phase-593', workspaceDir: env.dir, dryRun: true });
        assert.strictEqual(res.dryRun, true);
        assert.strictEqual(executor.executedCommands.length, 0);
        assert.ok(res.wouldWrite.length > 0);
        assert.strictEqual(env.git.calls.fetchBase.length, 0);
        assert.strictEqual(counters.save, 0);
        assert.strictEqual(treeHash(env.dir), before);
      } finally {
        env.cleanup();
      }
    }

    // post-release + record-check
    {
      const raw = makePhaseDefinition();
      raw.postRelease = {
        checks: [
          { id: 'smoke-cmd', title: 'Smoke command', type: 'command', command: 'echo check', timeoutSeconds: 5, readOnly: true },
          { id: 'smoke-checklist', title: 'Smoke checklist', type: 'checklist', items: ['Confirm'], readOnly: true }
        ]
      };
      const env = createPhaseEnvironment({
        definition: raw,
        seedCheckpoint: true,
        checkpointOverrides: { currentStep: 'POST_RELEASE', currentIssueIndex: 1 }
      });
      try {
        const counters = instrumentCheckpoint(env);
        const before = treeHash(env.dir);
        const executor = new FakeCommandExecutor({ handler: () => ({ exitCode: 0, stdout: 'ok' }) });
        const res = await new PhasePostReleaseUseCase({
          definitionRepository: env.defRepo,
          checkpointRepository: env.checkpointRepo,
          gitGateway: env.git,
          commandExecutor: executor,
          githubGateway: env.github,
          now: fixedNow()
        }).execute({ phaseId: 'phase-593', workspaceDir: env.dir, dryRun: true });
        assert.strictEqual(res.dryRun, true);
        assert.strictEqual(executor.executedCommands.length, 0);
        assert.ok(res.wouldWrite.some((line: string) => line.includes('smoke-cmd')));
        const rec = await new PhaseRecordCheckUseCase({
          definitionRepository: env.defRepo,
          checkpointRepository: env.checkpointRepo,
          now: fixedNow()
        }).execute({
          phaseId: 'phase-593',
          checkId: 'smoke-checklist',
          status: 'passed',
          reason: 'ok',
          workspaceDir: env.dir,
          dryRun: true
        });
        assert.strictEqual(rec.dryRun, true);
        assert.ok(rec.wouldWrite.length > 0);
        assert.strictEqual(counters.save, 0);
        assert.strictEqual(treeHash(env.dir), before);
      } finally {
        env.cleanup();
      }
    }

    // reset + resume
    {
      const env = createPhaseEnvironment({
        seedCheckpoint: true,
        checkpointOverrides: {
          currentStep: 'BLOCKED',
          stop: { code: 'checks_failed', reason: 'failed', humanGate: false, recordedAt: '2026-12-23T00:00:00.000Z' }
        }
      });
      try {
        const counters = instrumentCheckpoint(env);
        const cpPath = env.checkpointRepo.getCheckpointPath('phase-593');
        const before = treeHash(env.dir);
        const reset = await new PhaseResetUseCase({
          definitionRepository: env.defRepo,
          checkpointRepository: env.checkpointRepo
        }).execute({ phaseId: 'phase-593', dryRun: true });
        assert.strictEqual(reset.dryRun, true);
        assert.strictEqual(reset.wouldDelete, true);
        assert.strictEqual(reset.removed, false);
        assert.ok(fs.existsSync(cpPath));
        const resume = await new PhaseResumeUseCase({
          definitionRepository: env.defRepo,
          checkpointRepository: env.checkpointRepo,
          now: fixedNow()
        }).execute({ phaseId: 'phase-593', workspaceDir: env.dir, dryRun: true });
        assert.strictEqual(resume.dryRun, true);
        assert.ok(resume.wouldWrite.length > 0);
        assert.strictEqual(counters.save, 0);
        assert.strictEqual(counters.reset, 0);
        assert.strictEqual(treeHash(env.dir), before);
      } finally {
        env.cleanup();
      }
    }
  });

  test('PH-DRY-2 corrupted phase checkpoint fails closed for every reading command and reset is scoped recovery', async () => {
    const env = createPhaseEnvironment({ seedCheckpoint: true });
    try {
      const cpPath = env.checkpointRepo.getCheckpointPath('phase-593');
      fs.writeFileSync(cpPath, '{"schemaVersion":');
      const corruptedBytes = fs.readFileSync(cpPath);
      const taskA = path.join(env.dir, '.agyloop', 'tasks', '593.json');
      fs.mkdirSync(path.dirname(taskA), { recursive: true });
      fs.writeFileSync(taskA, '{"issue":593}\n');
      const taskBytes = fs.readFileSync(taskA);

      const commands: Array<[string, () => Promise<any>]> = [
        ['status', () => new PhaseStatusUseCase({ definitionRepository: env.defRepo, checkpointRepository: env.checkpointRepo }).execute({ phaseId: 'phase-593', workspaceDir: env.dir })],
        ['next', () => new PhaseNextUseCase({ definitionRepository: env.defRepo, checkpointRepository: env.checkpointRepo, gitGateway: env.git, githubGateway: env.github, issueReader: env.issueReader }).execute({ phaseId: 'phase-593', workspaceDir: env.dir })],
        ['merge', () => new PhaseMergeUseCase({ definitionRepository: env.defRepo, checkpointRepository: env.checkpointRepo, githubGateway: env.github, issueReader: env.issueReader }).execute({ phaseId: 'phase-593', workspaceDir: env.dir })],
        ['sync', () => new PhaseSyncUseCase({ definitionRepository: env.defRepo, checkpointRepository: env.checkpointRepo, gitGateway: env.git, githubGateway: env.github, syncRunner: { execute: async () => ({ success: true, message: 'ok' }) } }).execute({ phaseId: 'phase-593', workspaceDir: env.dir })],
        ['release', () => new PhaseReleaseUseCase({ definitionRepository: env.defRepo, checkpointRepository: env.checkpointRepo, gitGateway: env.git, githubGateway: env.github, milestoneRelease: { execute: async () => ({ success: true, phaseBranch: 'phase/593-smoke', baseBranch: 'main', dryRun: false, message: 'ok', evaluation: { releaseLabel: 'release:patch' } }) } }).execute({ phaseId: 'phase-593', workspaceDir: env.dir })],
        ['verify-release', () => new PhaseVerifyReleaseUseCase({ definitionRepository: env.defRepo, checkpointRepository: env.checkpointRepo, gitGateway: env.git, commandExecutor: new FakeCommandExecutor() }).execute({ phaseId: 'phase-593', workspaceDir: env.dir })],
        ['post-release', () => new PhasePostReleaseUseCase({ definitionRepository: env.defRepo, checkpointRepository: env.checkpointRepo, gitGateway: env.git, commandExecutor: new FakeCommandExecutor(), githubGateway: env.github }).execute({ phaseId: 'phase-593', workspaceDir: env.dir })],
        ['record-check', () => new PhaseRecordCheckUseCase({ definitionRepository: env.defRepo, checkpointRepository: env.checkpointRepo }).execute({ phaseId: 'phase-593', checkId: 'smoke-checklist', status: 'passed', reason: 'ok', workspaceDir: env.dir })],
        ['resume', () => new PhaseResumeUseCase({ definitionRepository: env.defRepo, checkpointRepository: env.checkpointRepo }).execute({ phaseId: 'phase-593', workspaceDir: env.dir })]
      ];
      for (const [label, run] of commands) {
        await assert.rejects(
          run(),
          (err: any) =>
            err instanceof PhaseOrchestrationError &&
            err.code === 'corrupt_state' &&
            err.message.includes(cpPath) &&
            err.message.includes('codeloop phase reset phase-593'),
          `${label} must fail closed on corrupt checkpoint`
        );
        assert.deepStrictEqual(fs.readFileSync(cpPath), corruptedBytes, `${label} must not overwrite corrupt checkpoint`);
      }

      // Wrong schema also fails closed.
      fs.writeFileSync(cpPath, JSON.stringify({ schemaVersion: 99 }));
      await assert.rejects(
        new PhaseStatusUseCase({ definitionRepository: env.defRepo, checkpointRepository: env.checkpointRepo }).execute({ phaseId: 'phase-593', workspaceDir: env.dir }),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'corrupt_state'
      );

      // Reset is explicit scoped recovery: only phase-593 file is removed, task files/others remain.
      fs.writeFileSync(cpPath, '{"schemaVersion":');
      const otherPhase = env.checkpointRepo.getCheckpointPath('phase-other');
      fs.mkdirSync(path.dirname(otherPhase), { recursive: true });
      fs.writeFileSync(otherPhase, '{"other":true}\n');
      const reset = await new PhaseResetUseCase({
        definitionRepository: env.defRepo,
        checkpointRepository: env.checkpointRepo
      }).execute({ phaseId: 'phase-593' });
      assert.strictEqual(reset.removed, true);
      assert.strictEqual(fs.existsSync(cpPath), false);
      assert.ok(fs.existsSync(otherPhase), 'other phase checkpoint must remain');
      assert.deepStrictEqual(fs.readFileSync(taskA), taskBytes, 'task checkpoint must remain byte-identical');
    } finally {
      env.cleanup();
    }
  });
});
