const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { ResolveSubagentUseCase, GetNextActionUseCase } = require('../../dist/application');
const { FileConfigRepository, FilePlanGenerator } = require('../../dist/infrastructure');
const { StateMachine, DEFAULT_INGEST_DIGEST_MAX_BYTES } = require('../../dist/domain');

class StateRepoDouble {
  public snapshot: any;
  constructor(snapshot: any) {
    this.snapshot = snapshot;
  }
  async load() {
    return this.snapshot;
  }
  async save(snapshot: any) {
    this.snapshot = snapshot;
  }
  async reset() {
    this.snapshot = null;
  }
  getStateFilePath() {
    return '/fake/tasks/609.json';
  }
}

describe('ingest digest prompt fan-in (issue #609)', () => {
  test('DISCOVERY and PLAN prompts include completed ingest digests and never raw CLI output', async () => {
    const useCase = new ResolveSubagentUseCase(new FileConfigRepository());
    const digest = {
      source: 'sentry-logs',
      type: 'cli',
      path: '/tmp/[Ingest - sentry-logs] - Demo.md',
      content: 'Root cause: nil session guard missing.'
    };

    const discoveryWith = useCase.buildDiscoveryTaskPrompt({
      issueNumber: 609,
      ingestDigests: [digest]
    });
    const discoveryEmpty = useCase.buildDiscoveryTaskPrompt({ issueNumber: 609 });
    assert.ok(discoveryWith.includes('### Ingest Digests (Read-Only External Context)'));
    assert.ok(discoveryWith.includes('sentry-logs'));
    assert.ok(discoveryWith.includes(digest.path));
    assert.ok(discoveryWith.includes(digest.content));
    assert.ok(!discoveryEmpty.includes('### Ingest Digests'));
    assert.strictEqual(
      useCase.buildDiscoveryTaskPrompt({ issueNumber: 609, ingestDigests: [] }),
      discoveryEmpty,
      'no completed digests must keep the legacy DISCOVERY prompt byte-identical'
    );

    const plannerWith = useCase.buildPlanningTaskPrompt({
      issueNumber: 609,
      ingestDigests: [digest]
    });
    const plannerEmpty = useCase.buildPlanningTaskPrompt({ issueNumber: 609 });
    assert.ok(plannerWith.includes('### Ingest Digests (Read-Only External Context)'));
    assert.ok(plannerWith.includes(digest.content));
    assert.ok(!plannerEmpty.includes('### Ingest Digests'));
    assert.strictEqual(
      useCase.buildPlanningTaskPrompt({ issueNumber: 609, ingestDigests: [] }),
      plannerEmpty,
      'no completed digests must keep the legacy PLAN prompt byte-identical'
    );

    // Oversized digest is truncated with an explicit marker.
    const oversized = 'A'.repeat(DEFAULT_INGEST_DIGEST_MAX_BYTES + 700);
    const bounded = useCase.buildDiscoveryTaskPrompt({
      issueNumber: 609,
      ingestDigests: [{ ...digest, content: oversized }]
    });
    assert.ok(bounded.includes('... [ingest digest truncated]'));
    assert.ok(!bounded.includes('A'.repeat(DEFAULT_INGEST_DIGEST_MAX_BYTES + 1)));

    // Integration through `next` at DISCOVERY.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ingest-prompts-'));
    try {
      fs.mkdirSync(path.join(dir, '.codeloop'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.codeloop', 'config.json'),
        JSON.stringify({
          ingest: {
            enabled: true,
            sources: [
              { name: 'sentry-logs', type: 'cli', command: 'cat data.json', prompt: 'Distill logs' }
            ]
          }
        })
      );
      fs.writeFileSync(path.join(dir, 'data.json'), 'RAW-ONLY-SENTINEL should never leak\n');
      const planDir = path.join(dir, 'artifacts', 'plans', '609-fanin');
      fs.mkdirSync(planDir, { recursive: true });
      fs.writeFileSync(path.join(planDir, 'CodeLoop Summary.md'), '# CodeLoop Execution Summary\n');
      const digestPath = path.join(planDir, '[Ingest - sentry-logs] - Fan In.md');
      fs.writeFileSync(digestPath, '# Distilled Sentry Digest\n\nRoot cause: nil session guard missing.\n');

      const sm = StateMachine.createInitial({ mode: 'plan', issue: 609 });
      sm.setPlanDir(planDir);
      sm.transition('DISCOVERY');
      sm.setIngestSources([
        {
          name: 'sentry-logs',
          type: 'cli',
          status: 'COMPLETED',
          digestPath,
          error: null,
          updatedAt: '2026-12-25T00:00:00.000Z'
        }
      ]);
      const repo = new StateRepoDouble(sm.toSnapshot());
      const nextUseCase = new GetNextActionUseCase(
        repo as any,
        new FileConfigRepository(),
        new FilePlanGenerator()
      );
      const result = await nextUseCase.execute({ workspaceDir: dir, issue: 609 });
      const prompt = result.invocationPayload?.Subagents?.[0]?.Prompt ?? '';
      assert.ok(prompt.includes('### Ingest Digests (Read-Only External Context)'));
      assert.ok(prompt.includes('Root cause: nil session guard missing.'));
      assert.ok(!prompt.includes('RAW-ONLY-SENTINEL'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
