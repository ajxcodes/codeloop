const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { ManageIngestUseCase } = require('../../dist/application');
const {
  FileConfigRepository,
  FilePlanGenerator
} = require('../../dist/infrastructure');
const { StateMachine } = require('../../dist/domain');
const { createStateRepository } = require('../helpers/state-repo.ts');

const CONFIG = {
  models: { ingester: 'flash_lite' },
  ingest: {
    enabled: true,
    sources: [
      { name: 'slack', type: 'mcp', server: 'slack', prompt: 'Find threads for {{issue}}' },
      { name: 'sentry-logs', type: 'cli', command: 'cat data.json', prompt: 'Distill logs' }
    ]
  }
};

async function setup(options: { config?: unknown; stage?: string; seedCheckpoint?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-manage-ingest-'));
  fs.mkdirSync(path.join(dir, '.codeloop'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.codeloop', 'config.json'),
    JSON.stringify(options.config ?? CONFIG)
  );
  const planDir = path.join(dir, 'artifacts', 'plans', '609-manage');
  fs.mkdirSync(planDir, { recursive: true });
  fs.writeFileSync(path.join(planDir, 'CodeLoop Summary.md'), '# CodeLoop Execution Summary\n');
  const repo = createStateRepository({ workspaceDir: dir, issue: 609 });
  if (options.seedCheckpoint !== false) {
    const sm = StateMachine.createInitial({ mode: 'plan', issue: 609 });
    sm.setPlanDir('artifacts/plans/609-manage');
    if ((options.stage ?? 'INGEST') === 'INGEST') {
      sm.transition('INGEST', { ingestNextStage: 'DISCOVERY' });
    } else {
      sm.transition(options.stage ?? 'DISCOVERY');
    }
    await repo.save(sm.toSnapshot());
  }
  const useCase = new ManageIngestUseCase(repo, new FileConfigRepository(), new FilePlanGenerator());
  return { dir, repo, planDir, useCase };
}

function readFileIfExists(file: string): string | null {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

describe('ManageIngestUseCase (issue #609)', () => {
  test('ManageIngestUseCase records per-source statuses, writes digests, appends INGEST token usage, and updates summary', async () => {
    // COMPLETED with default usage + redaction + summary.
    {
      const { dir, repo, planDir, useCase } = await setup();
      try {
        const result = await useCase.record({
          sourceName: 'slack',
          status: 'COMPLETED',
          digestText: '# Slack digest\n\nToken ghp_1234567890abcdef leaked\n',
          usage: { inputTokens: 10, outputTokens: 5 },
          title: 'Manage Test',
          workspaceDir: dir
        });
        assert.strictEqual(result.success, true, result.message);
        assert.ok(result.digestPath && fs.existsSync(result.digestPath));
        assert.strictEqual(path.basename(result.digestPath!), '[Ingest - slack] - Manage Test.md');
        const digestText = fs.readFileSync(result.digestPath!, 'utf8');
        assert.ok(!digestText.includes('ghp_1234567890abcdef'));
        assert.ok(digestText.includes('[REDACTED]'));

        const snapshot = JSON.parse(fs.readFileSync(repo.getStateFilePath(), 'utf8'));
        const record = snapshot.ingestSources.find((r: any) => r.name === 'slack');
        assert.strictEqual(record.status, 'COMPLETED');
        assert.strictEqual(record.digestPath, result.digestPath);
        assert.strictEqual(record.error, null);

        assert.strictEqual(result.recordedEntries.length, 1);
        const entry = result.recordedEntries[0];
        assert.strictEqual(entry.stage, 'INGEST');
        assert.strictEqual(entry.provider, 'ingest:mcp:slack');
        assert.strictEqual(entry.model, 'gemini-3.5-flash-lite');
        assert.strictEqual(entry.tier, 'flash_lite');
        assert.strictEqual(entry.inputTokens, 10);
        assert.strictEqual(entry.outputTokens, 5);
        assert.strictEqual(result.tokenSavings.contextIsolationSavedTokens, 0);

        const summary = fs.readFileSync(path.join(planDir, 'CodeLoop Summary.md'), 'utf8');
        assert.ok(summary.includes('## Ingest Sources'));
        assert.ok(summary.includes('| slack | mcp | COMPLETED |'));
        assert.ok(summary.includes('## Token Usage Ledger'));

        // SKIPPED + list merge/reconciled statuses.
        const skipped = await useCase.record({
          sourceName: 'sentry-logs',
          status: 'SKIPPED',
          reason: 'upstream unavailable',
          workspaceDir: dir
        });
        assert.strictEqual(skipped.success, true);
        assert.strictEqual(skipped.source?.status, 'SKIPPED');
        assert.strictEqual(skipped.digestPath, null);
        assert.strictEqual(skipped.error, 'upstream unavailable');

        const listed = await useCase.list({ workspaceDir: dir, issue: 609 });
        assert.deepStrictEqual(
          listed.sources.map((s: any) => [s.name, s.status]),
          [
            ['slack', 'COMPLETED'],
            ['sentry-logs', 'SKIPPED']
          ]
        );
        assert.strictEqual(listed.currentStage, 'INGEST');
        assert.strictEqual(listed.issue, 609);

        // Idempotent re-record overwrites the digest and does not duplicate records.
        const again = await useCase.record({
          sourceName: 'slack',
          status: 'COMPLETED',
          digestText: '# Slack digest v2\n',
          title: 'Manage Test',
          workspaceDir: dir
        });
        assert.strictEqual(again.success, true);
        assert.strictEqual(again.sources.length, 2);
        const overwritten = fs.readFileSync(again.digestPath!, 'utf8');
        assert.ok(overwritten.includes('Slack digest v2'));
        const summaryAgain = fs.readFileSync(path.join(planDir, 'CodeLoop Summary.md'), 'utf8');
        assert.strictEqual(summaryAgain.split('## Ingest Sources').length, 2);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // FAILED requires a reason; zero writes on refusal.
    {
      const { dir, repo, planDir, useCase } = await setup();
      try {
        const stateFile = repo.getStateFilePath();
        const summaryFile = path.join(planDir, 'CodeLoop Summary.md');
        const beforeState = readFileIfExists(stateFile);
        const beforeSummary = readFileIfExists(summaryFile);
        const failed = await useCase.record({
          sourceName: 'sentry-logs',
          status: 'FAILED',
          workspaceDir: dir
        });
        assert.strictEqual(failed.success, false);
        assert.strictEqual(readFileIfExists(stateFile), beforeState);
        assert.strictEqual(readFileIfExists(summaryFile), beforeSummary);

        const failedWithReason = await useCase.record({
          sourceName: 'sentry-logs',
          status: 'FAILED',
          reason: 'upstream 503',
          workspaceDir: dir
        });
        assert.strictEqual(failedWithReason.success, true);
        assert.strictEqual(failedWithReason.source?.error, 'upstream 503');
        assert.strictEqual(failedWithReason.digestPath, null);

        // Unknown source / wrong stage / missing digest / invalid usage refusals.
        const unknown = await useCase.record({
          sourceName: 'nope',
          status: 'SKIPPED',
          workspaceDir: dir
        });
        assert.strictEqual(unknown.success, false);
        const missingDigest = await useCase.record({
          sourceName: 'slack',
          status: 'COMPLETED',
          workspaceDir: dir
        });
        assert.strictEqual(missingDigest.success, false);
        const invalidUsage = await useCase.record({
          sourceName: 'slack',
          status: 'SKIPPED',
          usage: { inputTokens: -1, outputTokens: 5 },
          workspaceDir: dir
        });
        assert.strictEqual(invalidUsage.success, false);

        // Dry-run writes nothing.
        const dryState = readFileIfExists(stateFile);
        const drySummary = readFileIfExists(summaryFile);
        const dry = await useCase.record({
          sourceName: 'slack',
          status: 'COMPLETED',
          digestText: '# Dry run digest\n',
          title: 'Dry',
          dryRun: true,
          workspaceDir: dir
        });
        assert.strictEqual(dry.success, true);
        assert.strictEqual(dry.dryRun, true);
        assert.strictEqual(dry.recorded, false);
        assert.strictEqual(dry.persisted, false);
        assert.ok(Array.isArray(dry.wouldWrite) && dry.wouldWrite.length > 0);
        assert.strictEqual(readFileIfExists(stateFile), dryState);
        assert.strictEqual(readFileIfExists(summaryFile), drySummary);
        assert.ok(!fs.existsSync(path.join(planDir, '[Ingest - slack] - Dry.md')));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // Wrong stage and missing checkpoint refusals write nothing.
    {
      const { dir, repo, useCase } = await setup({ stage: 'DISCOVERY' });
      try {
        const stateFile = repo.getStateFilePath();
        const before = readFileIfExists(stateFile);
        const wrongStage = await useCase.record({
          sourceName: 'slack',
          status: 'SKIPPED',
          workspaceDir: dir
        });
        assert.strictEqual(wrongStage.success, false);
        assert.match(wrongStage.message, /only be filed at stage INGEST/i);
        assert.strictEqual(readFileIfExists(stateFile), before);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    {
      const { dir, repo, useCase } = await setup({ seedCheckpoint: false });
      try {
        const missing = await useCase.record({
          sourceName: 'slack',
          status: 'SKIPPED',
          workspaceDir: dir
        });
        assert.strictEqual(missing.success, false);
        assert.ok(!fs.existsSync(repo.getStateFilePath()));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // Cached tokens are recorded but excluded from totals.
    {
      const { dir, useCase } = await setup();
      try {
        const result = await useCase.record({
          sourceName: 'slack',
          status: 'SKIPPED',
          reason: 'skip',
          usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 100 },
          workspaceDir: dir
        });
        assert.strictEqual(result.success, true);
        assert.strictEqual(result.recordedEntries[0].cachedTokens, 100);
        assert.strictEqual(result.tokenSavings.observedTokens, 15);
        assert.strictEqual(result.recordedEntries[0].inputTokens + result.recordedEntries[0].outputTokens, 15);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // Fresh list merges configured sources with PENDING defaults.
    {
      const { dir, useCase } = await setup();
      try {
        const listed = await useCase.list({ workspaceDir: dir, issue: 609 });
        assert.deepStrictEqual(
          listed.sources.map((s: any) => [s.name, s.status]),
          [
            ['slack', 'PENDING'],
            ['sentry-logs', 'PENDING']
          ]
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
