const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { runCliInSandbox, beginCapture } = require('../helpers/cli-harness.ts');
const { runPhaseCommand } = require('../../dist/presentation/cli/commands/phase');
const { FakeCommandExecutor } = require('../helpers/fakes/command-executor.ts');
const {
  makePhaseDefinition,
  seedPhaseDefinition,
  seedPhaseCheckpoint,
  phaseCheckpointPath,
  readPhaseCheckpoint
} = require('../helpers/phase-fixtures.ts');
const { PhaseDefinition } = require('../../dist/domain');
const {
  COMMAND_CAPABILITIES,
  capabilityKey,
  KNOWN_LONG_FLAGS
} = require('../../dist/presentation/cli-flags');
const { parseArguments } = require('../../dist/presentation/cli');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function makePhaseDir(prefix = 'codeloop-phase-cli-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function treeHash(root: string): string {
  if (!fs.existsSync(root)) return 'absent';
  const lines: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a: any, b: any) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name !== '.git' && !full.includes(`${path.sep}.git${path.sep}`)) {
        lines.push(`${path.relative(root, full)} ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`);
      }
    }
  };
  walk(root);
  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
}

async function cli(args: string[], dir: string, mode: 'in-process' | 'subprocess' = 'in-process') {
  return runCliInSandbox(args, { dir, mode, stripAnsi: true });
}

describe('CLI phase family', () => {
  test('PH-CLI-1 phase prompt renders deterministically and writes only to explicit --out', async () => {
    const dir = makePhaseDir();
    try {
      seedPhaseDefinition(dir);
      const defPath = '.codeloop/phases/phase-593.json';
      const before = treeHash(dir);
      const a = await cli(['phase', 'prompt', defPath], dir, 'subprocess');
      assert.strictEqual(a.code, 0, a.stderr);
      const b = await cli(['phase', 'prompt', defPath], dir, 'subprocess');
      assert.strictEqual(b.code, 0, b.stderr);
      assert.strictEqual(a.stdout, b.stdout);
      assert.ok(a.stdout.includes('## Invariant Policy: Per-Issue'));
      assert.ok(a.stdout.includes('## Phase Metadata'));
      assert.ok(a.stdout.includes('phase/593-smoke'));
      assert.strictEqual(fs.existsSync(path.join(dir, '.agyloop')), false);
      assert.strictEqual(treeHash(dir), before);

      const dry = await cli(['phase', 'prompt', defPath, '--out', 'rendered.md', '--dry-run'], dir, 'subprocess');
      assert.strictEqual(dry.code, 0, dry.stderr);
      assert.ok(dry.stdout.includes('Would write'));
      assert.strictEqual(fs.existsSync(path.join(dir, 'rendered.md')), false);

      const real = await cli(['phase', 'prompt', defPath, '--out', 'rendered.md'], dir, 'subprocess');
      assert.strictEqual(real.code, 0, real.stderr);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'rendered.md'), 'utf8'), a.stdout);

      const refused = await cli(['phase', 'status', 'phase-593', '--out', 'x.md'], dir);
      assert.strictEqual(refused.code, 1);
      assert.ok(refused.stderr.includes('--out'), refused.stderr);
      assert.ok(refused.stderr.includes('phase prompt'), refused.stderr);
      assert.strictEqual(fs.existsSync(path.join(dir, 'x.md')), false);

      const refusedJson = await cli(['phase', 'prompt', defPath, '--json'], dir);
      assert.strictEqual(refusedJson.code, 1);
      assert.ok(refusedJson.stderr.includes('--json'), refusedJson.stderr);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PH-CLI-2 phase init and status exit nonzero on malformed or missing definitions with no writes', async () => {
    const dir = makePhaseDir();
    try {
      const dup = makePhaseDefinition();
      dup.id = 'duplicate-593';
      dup.issues = [
        { number: 593, rationale: 'first', mode: 'auto', risks: [] },
        { number: 593, rationale: 'duplicate', mode: 'auto', risks: [] }
      ];
      fs.mkdirSync(path.join(dir, '.codeloop', 'phases'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.codeloop', 'phases', 'duplicate-593.json'), JSON.stringify(dup));
      const initDup = await cli(['phase', 'init', '.codeloop/phases/duplicate-593.json', '--dry-run'], dir);
      assert.strictEqual(initDup.code, 1);
      assert.match(initDup.stderr, /duplicate/i);
      assert.strictEqual(fs.existsSync(path.join(dir, '.agyloop')), false);

      const initMissing = await cli(['phase', 'init', '.codeloop/phases/missing-593.json', '--dry-run'], dir);
      assert.strictEqual(initMissing.code, 1);
      assert.ok(initMissing.stderr.includes('definition_missing'));
      assert.strictEqual(fs.existsSync(path.join(dir, '.agyloop')), false);

      const statusDry = await cli(['phase', 'status', 'duplicate-593', '--dry-run'], dir);
      assert.strictEqual(statusDry.code, 1);
      assert.ok(statusDry.stderr.includes('does not modify state'), statusDry.stderr);

      // corrupt checkpoint: status and next exit 1 with named reset command and no writes
      const def = makePhaseDefinition();
      seedPhaseDefinition(dir, def);
      const cpPath = phaseCheckpointPath(dir, def.id);
      fs.mkdirSync(path.dirname(cpPath), { recursive: true });
      fs.writeFileSync(cpPath, '{"schemaVersion":');
      const corruptBytes = fs.readFileSync(cpPath);
      for (const args of [
        ['phase', 'status', 'phase-593', '--json'],
        ['phase', 'next', 'phase-593', '--json', '--dry-run']
      ]) {
        const res = await cli(args, dir);
        assert.strictEqual(res.code, 1, `${args.join(' ')}: ${res.stdout}`);
        assert.ok(res.stderr.includes('corrupt_state'), res.stderr);
        assert.ok(res.stderr.includes('codeloop phase reset phase-593'), res.stderr);
        assert.deepStrictEqual(fs.readFileSync(cpPath), corruptBytes);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PH-CLI-3 phase status and next emit single parseable JSON documents with dryRun markers', async () => {
    const dir = makePhaseDir();
    try {
      const def = makePhaseDefinition();
      seedPhaseDefinition(dir, def);
      seedPhaseCheckpoint(dir, def, {
        currentStep: 'COMPLETE',
        currentIssueIndex: 1,
        issues: [{ status: 'SYNCED', prNumber: 601, headSha: 'abc', mergeCommit: 'def', checksResult: 'passed' }],
        release: {
          status: 'VERIFIED',
          prNumber: 602,
          prUrl: 'https://github.com/example/repo/pull/602',
          headSha: 'ghi',
          mergeCommit: 'jkl',
          label: 'release:patch',
          targetVersion: '0.1.0',
          tagName: 'v0.1.0',
          tagSha: 'jkl',
          verifiedVersion: '0.1.0',
          verificationEvidence: 'ok',
          tagObservedAt: null,
          stopReason: null
        },
        postRelease: {
          status: 'PASSED',
          checks: [{ id: 'smoke-checklist', status: 'passed', reason: 'ok', evidence: 'confirmed', recordedAt: '2026-12-23T00:00:00.000Z' }]
        },
        reporting: { lastProgressIssue: 593, lastProgressMergeCommit: 'def', finalSummaryPosted: true }
      });
      const status = await cli(['phase', 'status', 'phase-593', '--json'], dir);
      assert.strictEqual(status.code, 0, status.stderr);
      assert.ok(!status.stdout.includes('\x1b'));
      const sp = JSON.parse(status.stdout);
      assert.strictEqual(sp.dryRun, false);
      assert.strictEqual(sp.step, 'COMPLETE');
      assert.strictEqual(sp.phaseId, 'phase-593');
      assert.ok(Array.isArray(sp.issues));
      assert.strictEqual(sp.release.tagName, 'v0.1.0');
      assert.strictEqual(sp.postRelease.checks[0].status, 'passed');
      assert.strictEqual(sp.stop, null);

      const next = await cli(['phase', 'next', 'phase-593', '--json', '--dry-run'], dir);
      assert.strictEqual(next.code, 0, next.stderr);
      const np = JSON.parse(next.stdout);
      assert.strictEqual(np.dryRun, true);
      assert.strictEqual(np.step, 'COMPLETE');
      assert.strictEqual(np.actionType, 'complete');
      assert.strictEqual(np.actionable, false);
      assert.ok(Array.isArray(np.wouldWrite));

      const blockedDir = makePhaseDir();
      try {
        const blockedDef = makePhaseDefinition();
        seedPhaseDefinition(blockedDir, blockedDef);
        seedPhaseCheckpoint(blockedDir, blockedDef, {
          currentStep: 'BLOCKED',
          stop: { code: 'checks_failed', reason: 'ci failed', humanGate: true, recordedAt: '2026-12-23T00:00:00.000Z' }
        });
        const blocked = await cli(['phase', 'next', 'phase-593', '--json'], blockedDir);
        assert.strictEqual(blocked.code, 0, blocked.stderr);
        const bp = JSON.parse(blocked.stdout);
        assert.strictEqual(bp.actionType, 'human_gate');
        assert.strictEqual(bp.actionable, false);
        assert.strictEqual(bp.stop.code, 'checks_failed');
      } finally {
        fs.rmSync(blockedDir, { recursive: true, force: true });
      }

      const refused = await cli(['phase', 'prompt', '.codeloop/phases/phase-593.json', '--json'], dir);
      assert.strictEqual(refused.code, 1);
      assert.ok(!refused.stdout.trimStart().startsWith('{'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PH-CLI-4 phase next --dry-run is idempotent and leaves checkpoints byte-identical', async () => {
    const dir = makePhaseDir();
    try {
      const def = makePhaseDefinition();
      seedPhaseDefinition(dir, def);
      const cpPath = seedPhaseCheckpoint(dir, def);
      const taskPath = path.join(dir, '.agyloop', 'tasks', '777.json');
      fs.mkdirSync(path.dirname(taskPath), { recursive: true });
      fs.writeFileSync(taskPath, '{"issue":777,"currentStage":"IMPLEMENT"}\n');
      const beforeTree = treeHash(dir);
      const beforeCp = fs.readFileSync(cpPath);
      const beforeTask = fs.readFileSync(taskPath);
      const a = await cli(['phase', 'next', 'phase-593', '--json', '--dry-run'], dir);
      const b = await cli(['phase', 'next', 'phase-593', '--json', '--dry-run'], dir);
      assert.strictEqual(a.code, 0, a.stderr);
      assert.strictEqual(b.code, 0, b.stderr);
      const pa = JSON.parse(a.stdout);
      const pb = JSON.parse(b.stdout);
      assert.strictEqual(pa.step, pb.step);
      assert.strictEqual(pa.actionType, pb.actionType);
      assert.strictEqual(pa.dryRun, true);
      assert.strictEqual(pa.actionType, 'start_issue');
      assert.deepStrictEqual(fs.readFileSync(cpPath), beforeCp);
      assert.deepStrictEqual(fs.readFileSync(taskPath), beforeTask);
      assert.strictEqual(treeHash(dir), beforeTree);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PH-CLI-5 phase reset clears only the named phase checkpoint', async () => {
    const dir = makePhaseDir();
    try {
      const def = makePhaseDefinition();
      seedPhaseDefinition(dir, def);
      const cpPath = seedPhaseCheckpoint(dir, def);
      const otherDef = makePhaseDefinition({ id: 'phase-other' });
      seedPhaseDefinition(dir, otherDef);
      const otherPath = seedPhaseCheckpoint(dir, otherDef);
      const taskPath = path.join(dir, '.agyloop', 'tasks', '999.json');
      fs.mkdirSync(path.dirname(taskPath), { recursive: true });
      fs.writeFileSync(taskPath, '{"issue":999}\n');
      const otherBytes = fs.readFileSync(otherPath);
      const taskBytes = fs.readFileSync(taskPath);

      const dry = await cli(['phase', 'reset', 'phase-593', '--dry-run'], dir);
      assert.strictEqual(dry.code, 0, dry.stderr);
      assert.ok(dry.stdout.includes('Would delete'), dry.stdout);
      assert.ok(fs.existsSync(cpPath));

      const real = await cli(['phase', 'reset', 'phase-593'], dir);
      assert.strictEqual(real.code, 0, real.stderr);
      assert.strictEqual(fs.existsSync(cpPath), false);
      assert.deepStrictEqual(fs.readFileSync(otherPath), otherBytes);
      assert.deepStrictEqual(fs.readFileSync(taskPath), taskBytes);

      const timer = readPhaseCheckpoint(dir, 'phase-other');
      assert.strictEqual(timer.phaseId, 'phase-other');

      const before = treeHash(dir);
      const invalid = await cli(['phase', 'reset', 'Bad-ID'], dir);
      assert.strictEqual(invalid.code, 1);
      assert.strictEqual(treeHash(dir), before);
      const unknown = await cli(['phase', 'reset', 'missing-phase'], dir);
      assert.strictEqual(unknown.code, 1);
      assert.strictEqual(treeHash(dir), before);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PH-CLI-6 help, skill, README and example document phase commands and operator-owned steps', async () => {
    const help = await cli(['--help'], makePhaseDir(), 'subprocess');
    assert.strictEqual(help.code, 0, help.stderr);
    assert.ok(help.stdout.includes('phase [subcommand]'), help.stdout);
    assert.ok(help.stdout.includes('init | status | next | prompt'), help.stdout);
    assert.ok(help.stdout.includes('--out <path>'), help.stdout);
    assert.ok(help.stdout.includes('phase status, phase next'), help.stdout);

    const skill = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'codeloop', 'SKILL.md'), 'utf8');
    const integrationSkill = fs.readFileSync(path.join(REPO_ROOT, 'integrations', 'opencode', 'codeloop-skill.md'), 'utf8');
    for (const doc of [skill, integrationSkill]) {
      assert.ok(doc.includes('codeloop phase'), 'skill must document codeloop phase');
      assert.ok(doc.includes('phase next'), 'skill must document phase next');
      assert.ok(doc.includes('--dry-run'), 'skill must document --dry-run');
      assert.ok(doc.includes('--json'), 'skill must document --json');
      assert.ok(doc.includes('--out'), 'skill must document --out');
      assert.match(doc, /Operator-owned|operator-owned/, 'skill must name operator-owned steps');
    }

    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    assert.ok(readme.includes('.codeloop/phases/'));
    assert.ok(readme.includes('.agyloop/phases/'));
    assert.ok(readme.includes('deterministic'));
    assert.ok(readme.includes('--out'));
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'docs', 'phase-orchestration.md')));
    assert.ok(fs.readFileSync(path.join(REPO_ROOT, 'docs', 'phase-orchestration.md'), 'utf8').includes('Operator-owned'));

    const exampleRaw = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'examples', 'phases', 'example.json'), 'utf8')
    );
    const example = PhaseDefinition.parse(exampleRaw);
    assert.strictEqual(example.collectorBranch, 'phase/example');
    assert.ok(!JSON.stringify(exampleRaw).toLowerCase().includes('lookout'));
  });

  test('PH-CLI-8 phase init human output redacts secrets from definition metadata', async () => {
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    const raw = makePhaseDefinition();
    raw.title = `Phase ${secret}`;
    raw.reporting = { updateUmbrella: true, redactPatterns: ['private\\.example\\.com'] };
    raw.standingRules = ['never print https://private.example.com/secret'];
    const dir = makePhaseDir();
    const prevCwd = process.cwd();
    try {
      process.chdir(dir);
      seedPhaseDefinition(dir, raw);
      const { buildDefaultGithub } = require('../helpers/phase-app.ts');
      const github = buildDefaultGithub(raw);
      const executor = new FakeCommandExecutor({
        handler: (command: string) => {
          if (command.includes("'rev-parse'") && command.includes("'--show-toplevel'")) {
            return { exitCode: 0, stdout: `${dir}\n` };
          }
          if (command.includes("'rev-parse'") && command.includes("'--abbrev-ref'")) {
            return { exitCode: 0, stdout: 'main\n' };
          }
          if (command.includes("'for-each-ref'")) {
            return { exitCode: 0, stdout: 'main\n' };
          }
          if (command.includes("'merge-base'")) {
            return { exitCode: 1, stdout: '' };
          }
          if (command.includes("'rev-parse'") && command.includes("'--verify'")) {
            return { exitCode: 0, stdout: 'abc123\n' };
          }
          return { exitCode: 0, stdout: '' };
        }
      });
      const ctx: any = {
        command: 'phase',
        effectiveCommand: 'phase',
        options: {
          phaseSubcommand: 'init',
          phaseArgs: ['phase-593'],
          dryRun: false,
          json: false,
          workspaceDir: dir,
          configPath: null,
          outPath: null,
          reason: null
        },
        lifecycleWorkspaceDir: dir,
        githubGateway: github,
        commandExecutor: executor,
        stateRepo: { load: () => null }
      };
      const capture = beginCapture();
      let code: number;
      try {
        code = await runPhaseCommand(ctx);
      } finally {
        capture.end();
      }
      assert.strictEqual(code, 0, capture.stderr());
      const output = capture.stdout();
      assert.ok(output.includes('[REDACTED]'), output);
      assert.ok(!output.includes(secret), output);
      assert.ok(!output.includes('private.example.com'), output);
      assert.ok(output.includes('phase-593'));
    } finally {
      process.chdir(prevCwd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PH-CLI-7 capability table, JSON contract fixtures, and flag vocabulary include phase keys', () => {
    const expected: Record<string, { dryRun: string; json: string }> = {
      'phase:init': { dryRun: 'supported', json: 'refused' },
      'phase:status': { dryRun: 'refused', json: 'supported' },
      'phase:next': { dryRun: 'supported', json: 'supported' },
      'phase:prompt': { dryRun: 'supported', json: 'refused' },
      'phase:reset': { dryRun: 'supported', json: 'refused' },
      'phase:resume': { dryRun: 'supported', json: 'refused' },
      'phase:sync': { dryRun: 'supported', json: 'refused' },
      'phase:merge': { dryRun: 'supported', json: 'refused' },
      'phase:release': { dryRun: 'supported', json: 'refused' },
      'phase:merge-release': { dryRun: 'supported', json: 'refused' },
      'phase:verify-release': { dryRun: 'supported', json: 'refused' },
      'phase:post-release': { dryRun: 'supported', json: 'refused' },
      'phase:record-check': { dryRun: 'supported', json: 'refused' }
    };
    for (const [key, cap] of Object.entries(expected)) {
      assert.deepStrictEqual(COMMAND_CAPABILITIES[key], cap, key);
    }
    assert.strictEqual(
      capabilityKey({
        command: 'phase',
        yolo: false,
        worktreeSubcommand: null,
        critiqueSubcommand: null,
        opencodeSubcommand: null,
        phaseSubcommand: 'next'
      }),
      'phase:next'
    );
    assert.strictEqual(
      capabilityKey({
        command: 'phase',
        yolo: false,
        worktreeSubcommand: null,
        critiqueSubcommand: null,
        opencodeSubcommand: null,
        phaseSubcommand: null
      }),
      'phase:status'
    );
    assert.ok(KNOWN_LONG_FLAGS.includes('--out'));
    const parsed = parseArguments(['phase', 'prompt', 'x.json', '--out', 'prompt.md', '--dry-run']);
    assert.strictEqual(parsed.command, 'phase');
    assert.strictEqual(parsed.options.phaseSubcommand, 'prompt');
    assert.deepStrictEqual([...parsed.options.phaseArgs], ['x.json']);
    assert.strictEqual(parsed.options.outPath, 'prompt.md');
    assert.strictEqual(parsed.options.outPathRequested, true);
    assert.strictEqual(parsed.options.dryRun, true);
    assert.deepStrictEqual([...parsed.unknownFlags], []);

    const domain = require('../../dist/domain');
    assert.ok(domain.CLI_DOCUMENTED_COMMANDS.includes('phase'));
    assert.ok(domain.STATE_MUTATING_COMMANDS.includes('phase'));
    assert.strictEqual(domain.CLI_COMMANDS.PHASE, 'phase');

    const contractSource = fs.readFileSync(path.join(REPO_ROOT, 'tests', 'presentation', 'cli-json-contract.test.ts'), 'utf8');
    for (const key of Object.keys(expected)) {
      assert.ok(contractSource.includes(`'${key}'`), `json contract fixture must cover ${key}`);
    }
  });
});
