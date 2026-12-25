/** The canonical seedTask composed with this suite's snapshot() default shape. */
function seedTaskAt(
  dir: string,
  issue: number,
  overrides: Record<string, unknown> = {}
): void {
  seedTaskCanonical(dir, snapshot({ issue, ...overrides }));
}

/**
 * codeloop - `--json` surface contract (#275, absorbed by #248 Wave 3)
 *
 * Two defects are pinned here:
 *
 *   A. `triage --json` printed a human banner to stdout BEFORE its JSON, so
 *      `codeloop triage --json | jq` died on the banner even though the command
 *      succeeded.
 *   B. `--json` was silently ignored by commands with no JSON surface, so a
 *      consumer got human text and exit 0.
 *
 * The enumeration is derived from `COMMAND_CAPABILITIES` — the SAME table the
 * capability gate reads — never a second hand-maintained list.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { runCli } = require('../../dist/presentation/cli');
const { buildChangeSetDigestCommand } = require('../../dist/application');
const { COMMAND_CAPABILITIES } = require('../../dist/presentation/cli-flags');
const { stripAnsi } = require('../helpers/cli-harness.ts');
const { seedTask: seedTaskCanonical } = require('../helpers/state-seed.ts');
const { runCliInSandbox: runCliInSandboxCanonical } = require('../helpers/cli-harness.ts');
const { makePhaseDefinition, seedPhaseDefinition, seedPhaseCheckpoint } = require('../helpers/phase-fixtures.ts');
const { StageLease } = require('../../dist/domain');

function seedPhaseJsonContract(dir: string, overrides: Record<string, unknown> = {}): void {
  const definition = makePhaseDefinition();
  seedPhaseDefinition(dir, definition);
  seedPhaseCheckpoint(dir, definition, overrides);
}

const ANSI_ESCAPE = /\x1b\[[0-9;]*m/g;
const SEEDED_AT = '2026-10-01T00:00:00.000Z';

interface CaptureResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}


function snapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: '1.0.0',
    currentStage: 'PLAN',
    mode: 'standard',
    issue: null,
    milestoneTitle: null,
    baseBranch: 'main',
    worktree: null,
    planDir: null,
    triagePayload: null,
    triageDisposition: null,
    createdAt: SEEDED_AT,
    updatedAt: SEEDED_AT,
    history: [{ stage: 'PLAN', timestamp: SEEDED_AT }],
    pausedAtGate: null,
    pausedAtTimestamp: null,
    totalHumanWaitMs: 0,
    planRevisionCount: 0,
    implementToGateLoops: 0,
    reviewDispatchCount: 0,
    ...overrides
  };
}

function seedRoot(dir: string, overrides: Record<string, unknown> = {}): void {
  fs.mkdirSync(path.join(dir, '.agyloop'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.agyloop', 'state.json'), JSON.stringify(snapshot(overrides)));
}


function initGitWorkspace(dir: string): void {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  // Issue #452: the provenance sidecar is written AFTER its digest is read, so
  // it must not itself become part of the change set it describes.
  fs.writeFileSync(path.join(dir, '.gitignore'), '*.provenance.json\n');
  fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });
}

/**
 * Issue #445: the provenance sidecar published beside a Tier 1 report.
 * `codeloop review` certifies a supplied report only when the sidecar names this
 * review's base and HEAD, so the positive-path fixtures seed it.
 */
function initCritiqueProvenance(dir: string, reportName: string, baseRef = 'main'): void {
  const headCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  // Issue #452: the sidecar binds content too, so the fixture seeds the
  // worktree's current change-set digest.
  const changeSetDigest = execFileSync('sh', ['-c', buildChangeSetDigestCommand()], {
    cwd: dir,
    encoding: 'utf8'
  }).trim();
  fs.writeFileSync(
    path.join(dir, `${reportName}.provenance.json`),
    JSON.stringify({ baseRef, headCommit, changeSetDigest })
  );
}


/**
 * One fixture per capability key. A key added to the table without a fixture
 * (or a fixture for a key that no longer exists) fails T-J1 — the enumeration
 * is the table's, not this file's.
 */
const CASES: Record<string, { args: string[]; seed?: (dir: string) => void }> = {
  '(default)': { args: ['--json'] },
  init: { args: ['init', '--json'] },
  next: { args: ['next', '--json'] },
  'branch-info': { args: ['branch-info', '--json'], seed: initGitWorkspace },
  status: { args: ['status', '--json'] },
  config: { args: ['config', '--json'] },
  models: { args: ['models', '--json'] },
  prompt: { args: ['prompt', '--json'] },
  reset: { args: ['reset', '--json'] },
  resume: { args: ['resume', '--json'] },
  halt: { args: ['halt', '--reason', 'quota', '--json'], seed: (dir) => seedRoot(dir, { currentStage: 'IMPLEMENT' }) },
  abort: { args: ['abort', '--json'] },
  transition: { args: ['transition', 'PLAN', '--json'] },
  'worktree:list': { args: ['worktree', 'list', '--json'] },
  'worktree:clean': { args: ['worktree', 'clean', '--json'] },
  'worktree:prune': { args: ['worktree', 'prune', '--json'] },
  'worktree:remove': { args: ['worktree', 'remove', '902', '--json'] },
  'critique:status': { args: ['critique', 'status', '--json'] },
  'critique:install': { args: ['critique', 'install', '--json'] },
  'critique:update': { args: ['critique', 'update', '--json'] },
  'ether:status': { args: ['ether', 'status', '--json'] },
  'ether:install': { args: ['ether', 'install', '--json'] },
  'ether:update': { args: ['ether', 'update', '--json'] },
  'opencode:install': { args: ['opencode', 'install', '--json'] },
  triage: {
    args: ['triage', '--issue', '901', '--json'],
    seed: (dir) => seedTaskAt(dir, 901, { currentStage: 'TRIAGE' })
  },
  review: {
    args: ['review', '--issue', '905', '--verdict-file', 'verdict.md', '--critique-report', 'critique.json', '--json'],
    seed: (dir) => {
      initGitWorkspace(dir);
      seedTaskAt(dir, 905, { currentStage: 'REVIEW' });
      fs.writeFileSync(path.join(dir, 'verdict.md'), 'REVIEW_STATUS: APPROVED\nREVIEW_SUMMARY: ok\n');
      // Issue #297: the hermetic Tier 1 evidence channel — the fixture never
      // shells out to a host `critique`, and the invariant still runs.
      fs.writeFileSync(
        path.join(dir, 'critique.json'),
        JSON.stringify({
          summary: 'Clean automated review',
          confidenceLevel: 'High',
          confidenceExplanation: 'diff verified',
          comments: []
        })
      );
      initCritiqueProvenance(dir, 'critique.json');
    }
  },
  // Issue #284: the gate evidence channel. The fixture files one valid block
  // against a checkpoint resting at the gate.
  'gate-report': {
    args: ['gate-report', '--issue', '906', '--report-file', 'gate.json', '--json'],
    seed: (dir) => {
      initGitWorkspace(dir);
      seedTaskAt(dir, 906, {
        currentStage: 'QUALITY_GATE',
        history: [{ stage: 'QUALITY_GATE', timestamp: SEEDED_AT }]
      });
      fs.writeFileSync(
        path.join(dir, 'gate.json'),
        [
          'GATE_REPORT_JSON:',
          '{ "verdict": "PASSED", "buildSystem": "node", "buildStatus": "PASSED",',
          '  "testsStatus": "PASSED (12 passed)", "testsPassed": 12, "testsFailed": 0,',
          '  "durationMs": 1000, "executedCommands": ["npm test"],',
          '  "smokeProtocol": "NOT_DECLARED", "notRun": [] }'
        ].join('\n')
      );
    }
  },
  // Issue #432: the deviation channel's read-only listing surface.
  deviation: { args: ['deviation', '--json'], seed: (dir) => seedRoot(dir) },
  // Issue #607: the stdio MCP server refuses --json on its own command (its
  // stdout carries JSON-RPC frames, not a single command document).
  mcp: { args: ['mcp', '--json'] },
  // Issue #606: lease inspection and heartbeat renewal surfaces.
  'lease:status': {
    args: ['lease', 'status', '--issue', '908', '--json'],
    seed: (dir) => {
      const now = new Date().toISOString();
      seedTaskAt(dir, 908, {
        currentStage: 'IMPLEMENT',
        activeLease: StageLease.acquire({
          issue: 908,
          stage: 'IMPLEMENT',
          role: 'implementer',
          attempt: 1,
          now,
          ttlSeconds: 120
        }).toJSON()
      });
    }
  },
  'lease:heartbeat': {
    args: ['lease', 'heartbeat', '--issue', '908', '--json'],
    seed: (dir) => {
      const now = new Date().toISOString();
      seedTaskAt(dir, 908, {
        currentStage: 'IMPLEMENT',
        activeLease: StageLease.acquire({
          issue: 908,
          stage: 'IMPLEMENT',
          role: 'implementer',
          attempt: 1,
          now,
          ttlSeconds: 120
        }).toJSON()
      });
    }
  },
  // Issue #601: await-ci status/tick are JSON surfaces; poll refuses --json.
  'await-ci:status': {
    args: ['await-ci', 'status', '--issue', '911', '--json'],
    seed: (dir) => {
      seedTaskAt(dir, 911, {
        currentStage: 'AWAIT_CI',
        ciWatch: {
          headSha: 'sha-1',
          status: 'passed',
          checks: [],
          startedAt: SEEDED_AT,
          completedAt: SEEDED_AT,
          timedOut: false,
          poll: {
            jobId: 'ci-poll:911:sha-1',
            status: 'completed',
            outcome: 'passed',
            startedAt: SEEDED_AT,
            heartbeatAt: SEEDED_AT,
            leaseExpiresAt: SEEDED_AT,
            lastPollAt: SEEDED_AT,
            finishedAt: SEEDED_AT,
            stopReason: 'checks_passed',
            attempts: 1,
            detail: null,
            failedChecks: []
          }
        }
      });
    }
  },
  'await-ci:tick': {
    args: ['await-ci', 'tick', '--issue', '911', '--json'],
    seed: (dir) => {
      seedTaskAt(dir, 911, {
        currentStage: 'AWAIT_CI',
        ciWatch: {
          headSha: 'sha-1',
          status: 'passed',
          checks: [],
          startedAt: SEEDED_AT,
          completedAt: SEEDED_AT,
          timedOut: false,
          poll: {
            jobId: 'ci-poll:911:sha-1',
            status: 'completed',
            outcome: 'passed',
            startedAt: SEEDED_AT,
            heartbeatAt: SEEDED_AT,
            leaseExpiresAt: SEEDED_AT,
            lastPollAt: SEEDED_AT,
            finishedAt: SEEDED_AT,
            stopReason: 'checks_passed',
            attempts: 1,
            detail: null,
            failedChecks: []
          }
        }
      });
    }
  },
  'await-ci:poll': { args: ['await-ci', 'poll', '--json'] },
  // Issue #604: token usage ingestion surface (valid small payload, no trip).
  usage: {
    args: ['usage', '--issue', '907', '--usage-file', 'usage.json', '--json'],
    seed: (dir) => {
      seedTaskAt(dir, 907, { currentStage: 'DISCOVERY' });
      fs.writeFileSync(
        path.join(dir, 'usage.json'),
        JSON.stringify({
          stage: 'DISCOVERY',
          provider: 'opencode',
          model: 'gemini-2.5-pro',
          tier: 'pro',
          inputTokens: 100,
          outputTokens: 50,
          cachedTokens: 0,
          estimatedCostUsd: 0.001
        })
      );
    }
  },
  // Issue #609: ingest is a real JSON surface; list mode is read-only.
  ingest: {
    args: ['ingest', '--issue', '609', '--json'],
    seed: (dir) => {
      seedTaskAt(dir, 609, { currentStage: 'INGEST' });
      fs.mkdirSync(path.join(dir, '.codeloop'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.codeloop', 'config.json'),
        JSON.stringify({
          ingest: {
            enabled: true,
            sources: [
              {
                name: 'slack',
                type: 'mcp',
                server: 'slack',
                prompt: 'Find threads for {{issue}}'
              }
            ]
          }
        })
      );
    }
  },
  // Issue #610: interview is a real JSON surface; skip-interview is a clean fixture.
  interview: {
    args: ['interview', '--issue', '910', '--json', '--skip-interview'],
    seed: (dir) => seedTaskAt(dir, 910, { currentStage: 'INTERVIEW' })
  },
  // Issue #557: the migration command has no JSON surface.
  'migrate-issue': { args: ['migrate-issue', '--json'] },
  // Issue #595: neither ledger command has a JSON surface.
  verify: { args: ['verify', '--json'] },
  'rebuild-state': { args: ['rebuild-state', '--json'] },
  plan: { args: ['plan', '--json'] },
  implement: { args: ['implement', '--json'] },
  commit: { args: ['commit', '--json'] },
  release: { args: ['release', '--json'] },
  yolo: { args: ['yolo', '--json'] },
  sync: { args: ['sync', '--json'] },
  'phase:init': { args: ['phase', 'init', 'x.json', '--json'] },
  'phase:status': {
    args: ['phase', 'status', 'phase-593', '--json'],
    seed: (dir: string) => seedPhaseJsonContract(dir)
  },
  'phase:next': {
    args: ['phase', 'next', 'phase-593', '--json'],
    seed: (dir: string) => seedPhaseJsonContract(dir, { currentStep: 'COMPLETE', currentIssueIndex: 1 })
  },
  'phase:prompt': { args: ['phase', 'prompt', 'x', '--json'] },
  'phase:reset': { args: ['phase', 'reset', 'phase-593', '--json'] },
  'phase:resume': { args: ['phase', 'resume', 'phase-593', '--json'] },
  'phase:sync': { args: ['phase', 'sync', 'phase-593', '--json'] },
  'phase:merge': { args: ['phase', 'merge', 'phase-593', '--json'] },
  'phase:release': { args: ['phase', 'release', 'phase-593', '--json'] },
  'phase:merge-release': { args: ['phase', 'merge-release', 'phase-593', '--json'] },
  'phase:verify-release': { args: ['phase', 'verify-release', 'phase-593', '--json'] },
  'phase:post-release': { args: ['phase', 'post-release', 'phase-593', '--json'] },
  'phase:record-check': { args: ['phase', 'record-check', 'phase-593', 'c', 'passed', '--json'] },
  // Issue #612: GitHub-backed swarm surfaces (T-J2 supplies their sandbox runner).
  swarm: { args: ['swarm', 'Swarm Contract', '--json'] },
  'phase:run': { args: ['phase', 'run', 'phase-612', '--json'] }
};

/**
 * Issue #612: GitHub-backed JSON fixtures for `swarm` and `phase:run`.
 * Creates/owns the sandbox, seeds a git repo + config + `.bin/gh` stub, and
 * restores process.env.PATH in finally.
 */
async function runGithubBackedJsonContractFixture(
  key: string,
  args: readonly string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  const safeKey = key.replace(/[^A-Za-z0-9_-]+/g, '_');
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), `codeloop-json-contract-${safeKey}-`));
  const repo = path.join(sandbox, 'repo');
  const stubBin = path.join(sandbox, '.bin');
  const previousPath = process.env.PATH;
  try {
    fs.mkdirSync(path.join(repo, '.codeloop', 'phases'), { recursive: true });
    fs.mkdirSync(stubBin, { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.codeloop', 'config.json'),
      JSON.stringify({
        git: { baseBranch: 'main', remote: 'origin' },
        phase: {
          execution: {
            mode: 'swarm',
            maxConcurrentIssues: 2,
            maxConcurrentSubagents: 2,
            tokenBudget: 100000,
            eventsFile: '.codeloop/swarm.events.jsonl',
            checkpointRoot: '.codeloop/swarm'
          }
        }
      })
    );
    const definition = makePhaseDefinition({
      id: 'phase-612',
      title: 'Phase 612',
      collectorBranch: 'phase/612-contract',
      baseBranch: 'main',
      milestone: { title: 'Swarm Contract' },
      issues: [
        { number: 612, rationale: 'a', mode: 'auto', risks: [] },
        { number: 613, rationale: 'b', mode: 'auto', risks: [] }
      ]
    });
    seedPhaseDefinition(repo, definition);
    const ghStub = `#!/bin/sh
case "$*" in
  *"api repos/example/contract/milestones"*)
    printf '%s\\n' '[{"number":12,"title":"Swarm Contract"}]'
    ;;
  *"issue list"*)
    printf '%s\\n' '[{"number":612,"title":"Swarm issue A","body":"","state":"OPEN","labels":[],"milestone":{"title":"Swarm Contract"}},{"number":613,"title":"Swarm issue B","body":"","state":"OPEN","labels":[],"milestone":{"title":"Swarm Contract"}}]'
    ;;
  *"issue view"*)
    printf '%s\\n' '{"number":612,"title":"Swarm issue A","body":"","state":"OPEN","labels":[],"milestone":{"title":"Swarm Contract"},"comments":[]}'
    ;;
  *) exit 1 ;;
esac
`;
    fs.writeFileSync(path.join(stubBin, 'gh'), ghStub, { mode: 0o755 });
    fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n');
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/example/contract.git'], {
      cwd: repo
    });
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'chore: seed'], { cwd: repo });
    process.env.PATH = `${stubBin}${path.delimiter}${previousPath ?? ''}`;
    return await runCliInSandboxCanonical(args, { dir: repo, stripAnsi: true });
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

describe('--json surface contract (#275)', () => {
  test('T-J1: the fixture map matches the capability table exactly', () => {
    const tableKeys = Object.keys(COMMAND_CAPABILITIES).sort();
    const fixtureKeys = Object.keys(CASES).sort();
    assert.deepStrictEqual(fixtureKeys, tableKeys);
  });

  test('T-J2/T-J7: every supported surface emits ONE document with a dryRun marker', async () => {
    const supported = Object.keys(COMMAND_CAPABILITIES).filter(
      (key) => (COMMAND_CAPABILITIES as any)[key].json === 'supported'
    );
    assert.ok(supported.length >= 9, 'the JSON surface must not shrink silently');

    for (const key of supported) {
      const fixture = CASES[key];
      const result =
        key === 'swarm' || key === 'phase:run'
          ? await runGithubBackedJsonContractFixture(key, fixture.args)
          : await runCliInSandboxCanonical(fixture.args, { seed: fixture.seed, stripAnsi: true });
      // `halt` predicts the real command's exit code (2) even in JSON mode.
      assert.ok(
        result.code === 0 || (key === 'halt' && result.code === 2),
        `${key}: ${result.stderr}`
      );
      assert.ok(!result.stdout.includes('\x1b'), `${key} must not emit ANSI on stdout`);
      let payload: any;
      try {
        payload = JSON.parse(result.stdout);
      } catch {
        assert.fail(`${key} did not emit a single JSON document:\n${result.stdout}\nstderr:${result.stderr}`);
      }
      assert.strictEqual(typeof payload.dryRun, 'boolean', `${key} payload must carry a dryRun marker`);
    }
  });

  test('T-J3: every refused surface errors and prints no JSON document', async () => {
    const refused = Object.keys(COMMAND_CAPABILITIES).filter(
      (key) => (COMMAND_CAPABILITIES as any)[key].json === 'refused'
    );
    for (const key of refused) {
      const fixture = CASES[key];
      const result = await runCliInSandboxCanonical(fixture.args, { seed: fixture.seed, stripAnsi: true });
      assert.notStrictEqual(result.code, 0, `${key} must refuse --json`);
      assert.ok(result.stderr.includes('--json'), `${key}: ${result.stderr}`);
      assert.ok(!result.stdout.trimStart().startsWith('{'), `${key} printed a JSON document`);
    }
  });

  test('T-J4: `triage --json` stdout is parseable on its own (the banner bug)', async () => {
    const result = await runCliInSandboxCanonical(['triage', '--issue', '901', '--json'], { seed: (dir: string) =>
      seedTaskAt(dir, 901, { currentStage: 'TRIAGE' }), stripAnsi: true });
    assert.strictEqual(result.code, 0, result.stderr);
    assert.ok(
      !result.stdout.includes('=== CodeLoop: PR Review Comments Triage ==='),
      `the banner must not precede the JSON document:\n${result.stdout}`
    );
    const payload = JSON.parse(result.stdout);
    assert.strictEqual(payload.dryRun, false);
    assert.strictEqual(typeof payload.stateUpdated, 'boolean');
    assert.ok(!('stateMachine' in payload), 'the payload must not serialise the entity');
  });

  test('T-J5: `status --json` is a single document with raw (ANSI-free) fields', async () => {
    const result = await runCliInSandboxCanonical(['status', '--json'], { seed: (dir: string) => {
      seedRoot(dir, { currentStage: 'COMPLETED', mode: 'standard', issue: 905 });
      seedTaskAt(dir, 999, { currentStage: 'PLAN' });
    }, stripAnsi: true });
    assert.strictEqual(result.code, 0, result.stderr);
    assert.ok(!result.stdout.includes('\x1b'), 'no ANSI in a JSON document');
    const payload = JSON.parse(result.stdout);
    assert.strictEqual(payload.dryRun, false);
    assert.strictEqual(payload.currentStage, 'PLAN');
    assert.strictEqual(payload.mode, 'standard');
    assert.strictEqual(payload.resolvedIssue, 999);
    assert.ok(Array.isArray(payload.activeTasks));
    assert.ok(Array.isArray(payload.history));
    assert.ok(!('stateMachine' in payload));
  });

  test('T-J6: `review --json --dry-run` asserts no unwritten state', async () => {
    const result = await runCliInSandboxCanonical(['review', '--issue', '905', '--verdict-file', 'verdict.md', '--critique-report', 'critique.json', '--json', '--dry-run'], { seed: (dir: string) => {
        initGitWorkspace(dir);
        seedTaskAt(dir, 905, { currentStage: 'REVIEW' });
        fs.writeFileSync(path.join(dir, 'verdict.md'), 'REVIEW_STATUS: APPROVED\nREVIEW_SUMMARY: ok\n');
        fs.writeFileSync(
          path.join(dir, 'critique.json'),
          JSON.stringify({
            summary: 'Clean automated review',
            confidenceLevel: 'High',
            confidenceExplanation: 'diff verified',
            comments: []
          })
        );
        initCritiqueProvenance(dir, 'critique.json');
      }, stripAnsi: true });
    assert.strictEqual(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.strictEqual(payload.dryRun, true);
    assert.strictEqual(payload.previousStage, 'REVIEW');
    assert.strictEqual(payload.currentStage, 'REVIEW');
    assert.strictEqual(payload.wouldSetStage, 'COMMIT');
    assert.strictEqual(payload.wouldRecordVerdict, 'APPROVED');
    assert.strictEqual(payload.wouldRecordCritiqueVerified, true);
    assert.ok(!('reviewVerdict' in payload), 'a dry run must not claim a filed verdict');
  });

  test('JP1: `review --json` carries the provenance as booleans, in one document (issue #297)', async () => {
    const fixture = CASES.review;
    const result = await runCliInSandboxCanonical(fixture.args, { seed: fixture.seed, stripAnsi: true });

    assert.strictEqual(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.strictEqual(payload.critiqueVerified, true);
    assert.strictEqual(payload.reviewerVerdict, 'APPROVED');
    assert.strictEqual(payload.reviewVerdict, 'APPROVED');
    assert.strictEqual(payload.verdictSource, 'reviewer-output');
    assert.strictEqual(typeof payload.dryRun, 'boolean');
  });

  test('T-J9: `triage --json --dry-run` reports a prediction, never a written disposition', async () => {
    const result = await runCliInSandboxCanonical(['triage', 'implement', '--issue', '901', '--dry-run', '--json'], { seed: (dir: string) => seedTaskAt(dir, 901, { currentStage: 'TRIAGE', mode: 'yolo' }), stripAnsi: true });
    assert.strictEqual(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);

    assert.strictEqual(payload.dryRun, true);
    assert.strictEqual(payload.stateUpdated, false);
    // The past-tense claim is the defect (#248, AC-275.6): nothing was written,
    // so no disposition may be reported as recorded, and no `recordedAt`
    // timestamp may be presented as a fact.
    assert.strictEqual(payload.dispositionRecorded, false);
    assert.strictEqual(payload.disposition, null);
    assert.ok(!JSON.stringify(payload).includes('recordedAt'), 'a dry run must not carry a recordedAt timestamp');
    // No PR feedback is readable in this fixture, so the PREDICTION is that
    // nothing would be recorded. With feedback, the triage use-case test
    // asserts `wouldRecordDisposition === true` while `dispositionRecorded`
    // stays false.
    assert.strictEqual(payload.wouldRecordDisposition, false);
  });
});
