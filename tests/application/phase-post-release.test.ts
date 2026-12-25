const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const {
  PhasePostReleaseUseCase,
  PhaseRecordCheckUseCase,
  PhaseStatusUseCase,
  PhaseNextUseCase
} = require('../../dist/application');
const { PhaseDefinition, PhaseOrchestrationError, formatPhaseProgressUpdate } = require('../../dist/domain');
const { FakeCommandExecutor } = require('../helpers/fakes/command-executor.ts');
const { makePhaseDefinition } = require('../helpers/phase-fixtures.ts');
const { createPhaseEnvironment } = require('../helpers/phase-app.ts');

function fixedNow(iso = '2026-12-23T01:00:00.000Z') {
  return () => new Date(iso);
}

function postEnv(checks: any[], options: Record<string, any> = {}) {
  const raw = options.definition ?? makePhaseDefinition();
  raw.postRelease = { checks };
  const env = createPhaseEnvironment({
    definition: raw,
    seedCheckpoint: true,
    checkpointOverrides: {
      currentStep: 'POST_RELEASE',
      currentIssueIndex: (raw.issues || []).length,
      issues: [{ status: 'SYNCED', prNumber: 701, mergeCommit: 'mc-593', checksResult: 'passed', triageRounds: 1, reviewRounds: 2 }],
      release: {
        status: 'VERIFIED',
        prNumber: 801,
        prUrl: 'https://github.com/example/repo/pull/801',
        headSha: 'rel-sha',
        mergeCommit: 'rel-merge',
        label: 'release:patch',
        targetVersion: '0.1.0',
        tagName: 'v0.1.0',
        tagSha: 'tag-sha',
        verifiedVersion: '0.1.0',
        verificationEvidence: 'version verified',
        tagObservedAt: null,
        stopReason: null
      },
      ...(options.checkpointOverrides ?? {})
    }
  });
  return env;
}

function runPost(env: any, executor: any, options: Record<string, any> = {}) {
  return new PhasePostReleaseUseCase({
    definitionRepository: env.defRepo,
    checkpointRepository: env.checkpointRepo,
    gitGateway: env.git,
    commandExecutor: executor,
    githubGateway: env.github,
    now: fixedNow(options.now)
  }).execute({ phaseId: 'phase-593', workspaceDir: env.dir, dryRun: options.dryRun === true });
}

function runRecord(env: any, params: Record<string, any>) {
  return new PhaseRecordCheckUseCase({
    definitionRepository: env.defRepo,
    checkpointRepository: env.checkpointRepo,
    now: fixedNow()
  }).execute({ phaseId: 'phase-593', workspaceDir: env.dir, ...params });
}

const commandCheck = (overrides: Record<string, any> = {}) => ({
  id: 'smoke-cmd',
  title: 'Smoke command',
  type: 'command',
  command: 'echo check',
  timeoutSeconds: 10,
  readOnly: true,
  ...overrides
});

const checklistCheck = (overrides: Record<string, any> = {}) => ({
  id: 'smoke-checklist',
  title: 'Smoke checklist',
  type: 'checklist',
  items: ['Confirm smoke'],
  readOnly: true,
  ...overrides
});

describe('Phase post-release checks', () => {
  test('PH-POST-1 runs command checks and records passed, failed, skipped and blocked with evidence', async () => {
    // passed
    const passEnv = postEnv([commandCheck(), checklistCheck()]);
    try {
      const executor = new FakeCommandExecutor({ handler: () => ({ exitCode: 0, stdout: 'smoke-ok' }) });
      const res = await runPost(passEnv, executor);
      const record = res.checkpoint.postRelease.checks.find((c: any) => c.id === 'smoke-cmd');
      assert.strictEqual(record.status, 'passed');
      assert.ok(record.evidence.includes('smoke-ok'));
      assert.ok(typeof record.recordedAt === 'string');
      assert.deepStrictEqual(res.pendingChecklist, ['smoke-checklist']);
      assert.deepStrictEqual(executor.executedCommands, ['echo check']);
    } finally {
      passEnv.cleanup();
    }

    // failed with redacted truncated evidence
    const failEnv = postEnv([commandCheck()]);
    try {
      const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
      const executor = new FakeCommandExecutor({
        handler: () => ({ exitCode: 2, stderr: `failed ${secret} ${'x'.repeat(1000)}` })
      });
      const res = await runPost(failEnv, executor);
      const record = res.checkpoint.postRelease.checks.find((c: any) => c.id === 'smoke-cmd');
      assert.strictEqual(record.status, 'failed');
      assert.ok(record.reason.includes('exited 2'));
      assert.ok(record.evidence.includes('[REDACTED]'));
      assert.ok(!record.evidence.includes(secret));
      assert.ok(record.evidence.length <= 405);
      assert.deepStrictEqual(res.failedChecks, ['smoke-cmd']);
      assert.strictEqual(res.checkpoint.postRelease.status, 'FAILED');
    } finally {
      failEnv.cleanup();
    }

    // timeout -> failed
    const timeoutEnv = postEnv([commandCheck()]);
    try {
      const executor = new FakeCommandExecutor({ handler: () => ({ exitCode: 1, timedOut: true, combinedOutput: 'hung' }) });
      const res = await runPost(timeoutEnv, executor);
      const record = res.checkpoint.postRelease.checks.find((c: any) => c.id === 'smoke-cmd');
      assert.strictEqual(record.status, 'failed');
      assert.ok(record.reason.includes('timed out'));
    } finally {
      timeoutEnv.cleanup();
    }

    // checklist manual recording and required reasons
    const checklistEnv = postEnv([checklistCheck()]);
    try {
      await assert.rejects(
        runRecord(checklistEnv, { checkId: 'smoke-checklist', status: 'skipped' }),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'record_refused'
      );
      const skipped = await runRecord(checklistEnv, {
        checkId: 'smoke-checklist',
        status: 'skipped',
        reason: 'not applicable'
      });
      assert.strictEqual(skipped.checkpoint.postRelease.checks[0].status, 'skipped');
      assert.strictEqual(skipped.checkpoint.postRelease.checks[0].reason, 'not applicable');
      const status = await new PhaseStatusUseCase({
        definitionRepository: checklistEnv.defRepo,
        checkpointRepository: checklistEnv.checkpointRepo
      }).execute({ phaseId: 'phase-593', workspaceDir: checklistEnv.dir });
      assert.strictEqual(status.postRelease.checks[0].status, 'skipped');
      assert.strictEqual(status.postRelease.checks[0].reason, 'not applicable');
    } finally {
      checklistEnv.cleanup();
    }

    const blockedEnv = postEnv([checklistCheck()]);
    try {
      const res = await runRecord(blockedEnv, {
        checkId: 'smoke-checklist',
        status: 'blocked',
        reason: 'waiting for operator'
      });
      assert.strictEqual(res.checkpoint.postRelease.checks[0].status, 'blocked');
      assert.strictEqual(res.checkpoint.postRelease.status, 'BLOCKED');
    } finally {
      blockedEnv.cleanup();
    }
  });

  test('PH-POST-2 requires restoration for non-read-only checks and blocks when restoration fails', async () => {
    // schema rejects readOnly:false without restoreCommand
    const bad = makePhaseDefinition();
    bad.postRelease = {
      checks: [commandCheck({ readOnly: false })]
    };
    assert.throws(
      () => PhaseDefinition.parse(bad),
      (err: any) => err instanceof PhaseOrchestrationError && err.code === 'malformed_definition' && /restoreCommand/.test(err.details.path)
    );

    // restore executes after pass and after failure
    const env = postEnv([
      commandCheck({ readOnly: false, restoreCommand: 'echo restore' })
    ]);
    try {
      let checkExit = 0;
      const executor = new FakeCommandExecutor({
        handler: (command: string) => {
          if (command === 'echo restore') return { exitCode: 0, stdout: 'restored' };
          return { exitCode: checkExit, stdout: 'check ran' };
        }
      });
      const pass = await runPost(env, executor);
      assert.strictEqual(pass.checkpoint.postRelease.checks[0].status, 'passed');
      assert.deepStrictEqual(executor.executedCommands, ['echo check', 'echo restore']);
      assert.ok(pass.checkpoint.postRelease.checks[0].evidence.includes('restore:'));

      // restore after a failing check too
      const env2 = postEnv([commandCheck({ readOnly: false, restoreCommand: 'echo restore' })]);
      try {
        const executor2 = new FakeCommandExecutor({
          handler: (command: string) =>
            command === 'echo restore'
              ? { exitCode: 0, stdout: 'restored' }
              : { exitCode: 1, stdout: 'failed check' }
        });
        const failRes = await runPost(env2, executor2);
        assert.strictEqual(failRes.checkpoint.postRelease.checks[0].status, 'failed');
        assert.deepStrictEqual(executor2.executedCommands, ['echo check', 'echo restore']);
      } finally {
        env2.cleanup();
      }
    } finally {
      env.cleanup();
    }

    // restore failure blocks with reason
    const blockedEnv = postEnv([
      commandCheck({ readOnly: false, restoreCommand: 'echo restore' })
    ]);
    try {
      const executor = new FakeCommandExecutor({
        handler: (command: string) =>
          command === 'echo restore'
            ? { exitCode: 1, stderr: 'restore failed' }
            : { exitCode: 0, stdout: 'check ok' }
      });
      const res = await runPost(blockedEnv, executor);
      const record = res.checkpoint.postRelease.checks[0];
      assert.strictEqual(record.status, 'blocked');
      assert.ok(record.reason.includes('Restoration failed'));
      assert.strictEqual(res.checkpoint.postRelease.status, 'BLOCKED');
      assert.deepStrictEqual(res.failedChecks, ['smoke-cmd']);
    } finally {
      blockedEnv.cleanup();
    }

    // read-only default executes no restore command
    const readOnlyEnv = postEnv([commandCheck()]);
    try {
      const executor = new FakeCommandExecutor({ handler: () => ({ exitCode: 0, stdout: 'ok' }) });
      const res = await runPost(readOnlyEnv, executor);
      assert.strictEqual(res.checkpoint.postRelease.checks[0].status, 'passed');
      assert.deepStrictEqual(executor.executedCommands, ['echo check']);
    } finally {
      readOnlyEnv.cleanup();
    }
  });

  test('PH-POST-3 records checklist items idempotently and rejects manual override of command checks', async () => {
    const env = postEnv([commandCheck(), checklistCheck()]);
    try {
      const executor = new FakeCommandExecutor({ handler: () => ({ exitCode: 0, stdout: 'ok' }) });
      await runPost(env, executor);
      assert.strictEqual(executor.executedCommands.length, 1);

      // rerun skips already-recorded command check
      await runPost(env, executor);
      assert.strictEqual(executor.executedCommands.length, 1, 'recorded command check must not rerun');

      // command check manual override refused
      await assert.rejects(
        runRecord(env, { checkId: 'smoke-cmd', status: 'passed', reason: 'manual' }),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'record_refused'
      );

      // checklist record once; same result idempotent byte-identical
      const cpPath = env.checkpointRepo.getCheckpointPath('phase-593');
      const first = await runRecord(env, {
        checkId: 'smoke-checklist',
        status: 'passed',
        reason: 'confirmed'
      });
      assert.strictEqual(first.checkpoint.postRelease.checks.find((c: any) => c.id === 'smoke-checklist').status, 'passed');
      const bytesAfterFirst = fs.readFileSync(cpPath, 'utf8');
      const second = await runRecord(env, {
        checkId: 'smoke-checklist',
        status: 'passed',
        reason: 'confirmed'
      });
      assert.strictEqual(second.dryRun, false);
      assert.match(second.message, /already recorded/);
      assert.strictEqual(fs.readFileSync(cpPath, 'utf8'), bytesAfterFirst);

      // conflicting result refuses with no write
      await assert.rejects(
        runRecord(env, { checkId: 'smoke-checklist', status: 'failed', reason: 'changed' }),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'record_refused'
      );
      assert.strictEqual(fs.readFileSync(cpPath, 'utf8'), bytesAfterFirst);
    } finally {
      env.cleanup();
    }
  });

  test('PH-POST-4 redacts secrets in smoke evidence, progress comments and final summary', async () => {
    const raw = makePhaseDefinition();
    raw.title = 'Phase ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    raw.reporting = { updateUmbrella: true, redactPatterns: ['private\\.example\\.com'] };
    raw.postRelease = { checks: [commandCheck({ command: 'echo secret-check' })] };
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    const env = createPhaseEnvironment({
      definition: raw,
      seedCheckpoint: true,
      checkpointOverrides: {
        currentStep: 'POST_RELEASE',
        currentIssueIndex: 1,
        issues: [{ status: 'SYNCED', prNumber: 701, mergeCommit: 'mc-593', checksResult: 'passed', triageRounds: 1, reviewRounds: 2 }],
        release: {
          status: 'VERIFIED',
          prNumber: 801,
          prUrl: 'https://github.com/example/repo/pull/801',
          headSha: 'rel-sha',
          mergeCommit: 'rel-merge',
          label: 'release:patch',
          targetVersion: '0.1.0',
          tagName: 'v0.1.0',
          tagSha: 'tag-sha',
          verifiedVersion: '0.1.0',
          verificationEvidence: 'version verified',
          tagObservedAt: null,
          stopReason: null
        }
      }
    });
    try {
      const executor = new FakeCommandExecutor({
        handler: () => ({
          exitCode: 0,
          stdout: `ok ${secret} https://user:pass@host/path?token=supersecretvalue https://private.example.com/dash`
        })
      });
      const res = await runPost(env, executor);
      const evidence = res.checkpoint.postRelease.checks[0].evidence;
      assert.ok(evidence.includes('[REDACTED]'));
      for (const leaked of [secret, 'user:pass', 'supersecretvalue', 'private.example.com']) {
        assert.ok(!evidence.includes(leaked), `evidence must redact ${leaked}: ${evidence}`);
      }
      assert.ok(!JSON.stringify(res.checkpoint).includes(secret));

      const status = await new PhaseStatusUseCase({
        definitionRepository: env.defRepo,
        checkpointRepository: env.checkpointRepo
      }).execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.ok(!JSON.stringify(status).includes(secret));
      assert.ok(JSON.stringify(status).includes('[REDACTED]'));

      const next = await new PhaseNextUseCase({
        definitionRepository: env.defRepo,
        checkpointRepository: env.checkpointRepo,
        gitGateway: env.git,
        githubGateway: env.github,
        issueReader: env.issueReader,
        now: fixedNow()
      }).execute({ phaseId: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(next.actionType, 'complete');
      const summaryPost = env.github.postedComments.find((c: any) => c.comment.includes('codeloop-phase-summary:phase-593'));
      assert.ok(summaryPost, 'final summary posted to umbrella');
      const summary = summaryPost.comment;
      for (const leaked of [secret, 'user:pass', 'supersecretvalue', 'private.example.com']) {
        assert.ok(!summary.includes(leaked), `summary leaked ${leaked}`);
      }
      assert.ok(summary.includes('[REDACTED]'));
      assert.ok(summary.includes('Issues:'));
      assert.ok(summary.includes('PRs:'));
      assert.ok(summary.includes('Merge commits:'));
      assert.ok(summary.includes('Checks:'));
      assert.ok(summary.includes('Triage rounds: 1'));
      assert.ok(summary.includes('Review rounds: 2'));
      assert.ok(summary.includes('Release: VERIFIED'));
      assert.ok(summary.includes('Tag:'));
      assert.ok(summary.includes('Post-release:'));
      assert.ok(summary.includes('Stop reason:'));
    } finally {
      env.cleanup();
    }
  });
});
