const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { InitPhaseUseCase } = require('../../dist/application');
const { PhaseOrchestrationError } = require('../../dist/domain');
const {
  createPhaseEnvironment,
  defaultPhaseIssues
} = require('../helpers/phase-app.ts');
const { makePhaseDefinition } = require('../helpers/phase-fixtures.ts');

function treeHash(root: string): string {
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

function makeInit(env: any, now = '2026-12-23T00:00:00.000Z') {
  return new InitPhaseUseCase({
    definitionRepository: env.defRepo,
    checkpointRepository: env.checkpointRepo,
    gitGateway: env.git,
    githubGateway: env.github,
    now: () => new Date(now)
  });
}

async function expectNamedFailure(env: any, code: string, pattern?: RegExp): Promise<void> {
  await assert.rejects(
    makeInit(env).execute({ argument: 'phase-593', workspaceDir: env.dir, dryRun: true }),
    (err: any) => {
      assert.ok(err instanceof PhaseOrchestrationError, `expected PhaseOrchestrationError, got ${err}`);
      assert.strictEqual(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
      if (pattern) assert.match(err.message, pattern);
      return true;
    }
  );
  assert.strictEqual(fs.existsSync(path.join(env.dir, '.agyloop')), false, 'no checkpoint directory may be created');
  assert.strictEqual(env.git.calls.ensure.length, 0, 'ensureCollectorBranch must not be called on validation failure');
}

describe('Phase validation and init', () => {
  test('PH-VAL-1 resolves collector, base, milestone, umbrella, and ordered issues', async () => {
    const raw = makePhaseDefinition();
    raw.issues = [
      { number: 701, rationale: 'fix first', mode: 'bug', risks: ['risk one'] },
      { number: 702, rationale: 'feature second', mode: 'enhancement', risks: [] }
    ];
    const env = createPhaseEnvironment({ definition: raw });
    delete env.github.issuesByNumber[593];
    env.github.issuesByNumber = {};
    env.github.strictIssueData = undefined;
    // Rebuild ordered issues through the configured fake map.
    const issues = defaultPhaseIssues(raw);
    env.github.issuesByNumber = issues;
    env.github.listMilestoneIssuesMap = { [raw.milestone.title]: Object.values(issues) };
    try {
      const result = await makeInit(env).execute({
        argument: 'phase-593',
        workspaceDir: env.dir
      });
      assert.strictEqual(result.created, true);
      assert.strictEqual(result.dryRun, false);
      assert.strictEqual(result.context.workspaceRoot, env.dir);
      assert.strictEqual(result.context.milestone.title, 'Phase 593: Smoke');
      assert.strictEqual(result.context.umbrellaIssue.number, 590);
      assert.deepStrictEqual(result.context.issues.map((i: any) => i.number), [701, 702]);
      assert.strictEqual(result.context.issues[0].rationale, 'fix first');
      assert.strictEqual(result.context.issues[0].mode, 'bug');
      assert.deepStrictEqual(result.context.issues[0].risks, ['risk one']);
      assert.strictEqual(result.context.issues[0].inferredBaseBranch, 'phase/593-smoke');
      assert.strictEqual(env.git.calls.ensure.length, 1);
      assert.strictEqual(env.git.calls.ensure[0].dryRun, false);
      assert.strictEqual(env.git.calls.ensure[0].collectorBranch, 'phase/593-smoke');
      assert.strictEqual(result.checkpoint.currentStep, 'ISSUE');
      assert.ok(fs.existsSync(result.checkpointPath));
      assert.strictEqual(result.checkpoint.issues.length, 2);
    } finally {
      env.cleanup();
    }
  });

  test('PH-VAL-2 fails branch mismatch, missing milestone, missing issue, and outside-milestone issues with no writes', async () => {
    const branchEnv = createPhaseEnvironment();
    branchEnv.github.issuesByNumber[593].labels = ['phase:999'];
    try {
      await expectNamedFailure(branchEnv, 'branch_mismatch', /#593/);
    } finally {
      branchEnv.cleanup();
    }

    const milestoneEnv = createPhaseEnvironment();
    milestoneEnv.github.milestoneSummaries = [];
    try {
      await expectNamedFailure(milestoneEnv, 'milestone_missing', /Phase 593/);
    } finally {
      milestoneEnv.cleanup();
    }

    const missingEnv = createPhaseEnvironment();
    missingEnv.github.strictFailsFor.push(593);
    try {
      await expectNamedFailure(missingEnv, 'issue_missing', /#593/);
    } finally {
      missingEnv.cleanup();
    }

    const outsideEnv = createPhaseEnvironment();
    outsideEnv.github.issuesByNumber[593].milestone = { title: 'Other Milestone' };
    try {
      await expectNamedFailure(outsideEnv, 'issue_outside_milestone', /#593/);
    } finally {
      outsideEnv.cleanup();
    }
  });

  test('PH-VAL-3 fails umbrella-in-order and duplicate ordering with no writes', async () => {
    const umbrellaRaw: any = makePhaseDefinition();
    umbrellaRaw.issues = [{ number: umbrellaRaw.umbrellaIssue, rationale: 'umbrella', mode: 'auto', risks: [] }];
    const umbrellaEnv = createPhaseEnvironment();
    try {
      fs.writeFileSync(
        path.join(umbrellaEnv.dir, '.codeloop', 'phases', 'phase-593.json'),
        JSON.stringify(umbrellaRaw)
      );
      await expectNamedFailure(umbrellaEnv, 'malformed_definition', /#590/);
    } finally {
      umbrellaEnv.cleanup();
    }

    const duplicateRaw: any = makePhaseDefinition();
    duplicateRaw.issues = [
      { number: 610, rationale: 'first', mode: 'auto', risks: [] },
      { number: 610, rationale: 'second', mode: 'auto', risks: [] }
    ];
    const duplicateEnv = createPhaseEnvironment();
    try {
      fs.writeFileSync(
        path.join(duplicateEnv.dir, '.codeloop', 'phases', 'phase-593.json'),
        JSON.stringify(duplicateRaw)
      );
      await expectNamedFailure(duplicateEnv, 'malformed_definition', /610/);
    } finally {
      duplicateEnv.cleanup();
    }
  });

  test('PH-VAL-4 init is idempotent and dry-run performs no writes or git mutations', async () => {
    const env = createPhaseEnvironment();
    try {
      const first = await makeInit(env).execute({ argument: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(first.created, true);
      const saved = env.checkpointRepo.load('phase-593');
      assert.ok(saved);
      env.checkpointRepo.save(saved!.withStep('MERGE', 0, '2026-12-23T00:05:00.000Z'));

      const second = await makeInit(env).execute({ argument: 'phase-593', workspaceDir: env.dir });
      assert.strictEqual(second.created, false);
      assert.strictEqual(second.checkpoint.currentStep, 'MERGE');
      assert.strictEqual(second.checkpoint.issues[0].status, 'PENDING');
      assert.strictEqual(env.git.calls.ensure.length, 1, 'idempotent re-init must not call ensureCollectorBranch again');
      assert.deepStrictEqual(second.wouldWrite, []);
    } finally {
      env.cleanup();
    }

    const dryEnv = createPhaseEnvironment();
    try {
      const before = treeHash(dryEnv.dir);
      const result = await makeInit(dryEnv).execute({
        argument: 'phase-593',
        workspaceDir: dryEnv.dir,
        dryRun: true
      });
      assert.strictEqual(result.created, true);
      assert.strictEqual(result.dryRun, true);
      assert.ok(result.wouldWrite.some((line: string) => line.includes('phase checkpoint')));
      assert.strictEqual(dryEnv.git.calls.ensure.length, 1);
      assert.strictEqual(dryEnv.git.calls.ensure[0].dryRun, true);
      assert.deepStrictEqual(dryEnv.git.branches, ['main'], 'dry-run must not create the collector branch');
      assert.strictEqual(fs.existsSync(path.join(dryEnv.dir, '.agyloop')), false, 'dry-run must not create phase state');
      assert.strictEqual(treeHash(dryEnv.dir), before, 'dry-run workspace tree must be byte-identical');
    } finally {
      dryEnv.cleanup();
    }
  });
});
