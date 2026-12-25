const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const { makePhaseDefinition } = require('../helpers/phase-fixtures.ts');

function treeHash(root: string): string {
  if (!fs.existsSync(root)) return 'absent';
  const lines: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a: any, b: any) => a.name.localeCompare(b.name))) {
      if (entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const rel = path.relative(root, full);
        lines.push(
          `${rel} ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`
        );
      }
    }
  };
  walk(root);
  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function createRepo(options: {
  milestone?: string;
  mode?: string;
  maxConcurrentIssues?: number;
  maxConcurrentSubagents?: number;
  tokenBudget?: number;
  issues?: Array<{ number: number; title: string; body?: string; state?: string }>;
  phaseDefinition?: Record<string, any>;
  seedTask612Tokens?: number;
} = {}) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-swarm-cli-'));
  const repo = path.join(sandbox, 'repo');
  const binDir = path.join(sandbox, 'bin');
  const milestone = options.milestone ?? 'Swarm CLI';
  const issues = options.issues ?? [
    { number: 612, title: 'Swarm issue A', body: '' },
    { number: 613, title: 'Swarm issue B', body: '' }
  ];
  fs.mkdirSync(path.join(repo, '.codeloop', 'phases'), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  fs.writeFileSync(
    path.join(repo, '.codeloop', 'config.json'),
    `${JSON.stringify(
      {
        git: { baseBranch: 'main', remote: 'origin' },
        phase: {
          execution: {
            mode: options.mode ?? 'swarm',
            maxConcurrentIssues: options.maxConcurrentIssues ?? 2,
            maxConcurrentSubagents: options.maxConcurrentSubagents ?? 2,
            tokenBudget: options.tokenBudget ?? 100000,
            onBudgetExhausted: 'stop_new_dispatches',
            leaseTtlSeconds: 900,
            heartbeatSeconds: 30,
            eventsFile: '.codeloop/swarm.events.jsonl',
            checkpointRoot: '.codeloop/swarm',
            waves: [],
            serialGroups: []
          }
        }
      },
      null,
      2
    )}\n`
  );

  if (options.phaseDefinition) {
    fs.writeFileSync(
      path.join(repo, '.codeloop', 'phases', `${options.phaseDefinition.id}.json`),
      `${JSON.stringify(options.phaseDefinition, null, 2)}\n`
    );
  }

  const milestonesJson = JSON.stringify([{ number: 9, title: milestone }]);
  const issuesJson = JSON.stringify(
    issues.map((issue) => ({
      number: issue.number,
      title: issue.title,
      body: issue.body ?? '',
      state: issue.state ?? 'OPEN',
      labels: [],
      milestone: { title: milestone }
    }))
  );
  const viewJson = JSON.stringify({
    number: issues[0].number,
    title: issues[0].title,
    body: issues[0].body ?? '',
    state: issues[0].state ?? 'OPEN',
    labels: [],
    milestone: { title: milestone },
    comments: []
  });
  const stub = `#!/bin/sh
case "$*" in
  *"milestones"*)
    printf '%s\\n' ${shellQuote(milestonesJson)}
    ;;
  *"issue list"*)
    printf '%s\\n' ${shellQuote(issuesJson)}
    ;;
  *"issue view"*)
    printf '%s\\n' ${shellQuote(viewJson)}
    ;;
  *) exit 1 ;;
esac
`;
  fs.writeFileSync(path.join(binDir, 'gh'), stub, { mode: 0o755 });
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'smoke@example.test'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'smoke'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/example/swarm-cli.git'], {
    cwd: repo
  });
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['commit', '-qm', 'chore: seed'], { cwd: repo });

  if (options.seedTask612Tokens !== undefined) {
    const tokens = options.seedTask612Tokens;
    const taskPath = path.join(repo, '.agyloop', 'tasks', '612.json');
    fs.mkdirSync(path.dirname(taskPath), { recursive: true });
    fs.writeFileSync(
      taskPath,
      JSON.stringify({
        version: '1.0.0',
        currentStage: 'PLAN',
        mode: 'standard',
        issue: 612,
        baseBranch: 'main',
        worktree: null,
        planDir: null,
        createdAt: '2026-12-25T00:00:00.000Z',
        updatedAt: '2026-12-25T00:00:00.000Z',
        history: [{ stage: 'PLAN', timestamp: '2026-12-25T00:00:00.000Z' }],
        tokenLedger: [
          {
            stage: 'PLAN',
            provider: 'opencode',
            model: 'gemini-2.5-pro',
            tier: 'pro',
            inputTokens: Math.floor(tokens * 0.66),
            outputTokens: tokens - Math.floor(tokens * 0.66),
            cachedTokens: 0,
            estimatedCostUsd: 0.001
          }
        ]
      })
    );
  }

  return {
    sandbox,
    repo,
    binDir,
    milestone,
    cleanup: () => fs.rmSync(sandbox, { recursive: true, force: true })
  };
}

async function runCli(
  ctx: { repo: string; binDir: string },
  args: readonly string[],
  extraEnv: Record<string, string> = {}
) {
  return runCliInSandbox(args, {
    dir: ctx.repo,
    mode: 'subprocess',
    stripAnsi: true,
    env: {
      PATH: `${ctx.binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      AGY_SUBAGENT: '',
      ...extraEnv
    }
  });
}

function readEvents(repo: string): any[] {
  const file = path.join(repo, '.codeloop', 'swarm.events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .trimEnd()
    .split('\n')
    .filter(Boolean)
    .map((line: string) => JSON.parse(line));
}

describe('CLI swarm (issue #612)', () => {
  test('SW7: codeloop swarm <milestone> runs N issues with isolated worktrees and verify accepts the event stream', async () => {
    const ctx = createRepo();
    try {
      const run = await runCli(ctx, [
        'swarm',
        ctx.milestone,
        '--json',
        '--workspace',
        ctx.repo
      ]);
      assert.strictEqual(run.code, 0, run.stderr);
      const payload = JSON.parse(run.stdout);
      assert.strictEqual(payload.dryRun, false);
      assert.strictEqual(payload.dispatched.length, 2);
      const worktrees = payload.dispatched.map((entry: any) => entry.worktreePath);
      assert.strictEqual(new Set(worktrees).size, 2);
      assert.ok(worktrees.some((p: string) => p.endsWith(path.join('.worktrees', '612'))));
      assert.ok(worktrees.some((p: string) => p.endsWith(path.join('.worktrees', '613'))));
      for (const issue of [612, 613]) {
        assert.ok(fs.existsSync(path.join(ctx.repo, '.agyloop', 'tasks', `${issue}.json`)));
      }
      const workerCheckpoints = payload.dispatched.map((entry: any) => entry.workerCheckpointPath);
      assert.strictEqual(new Set(workerCheckpoints).size, 2);
      for (const checkpoint of workerCheckpoints) {
        assert.ok(fs.existsSync(checkpoint), checkpoint);
      }
      const events = readEvents(ctx.repo);
      assert.strictEqual(events.filter((event) => event.type === 'SWARM_ISSUE_DISPATCHED').length, 2);
      for (const event of events) {
        assert.strictEqual(event.schema_version, 1);
        assert.deepStrictEqual(Object.keys(event), [
          'schema_version',
          'seq',
          'ts',
          'actor',
          'stage',
          'type',
          'payload',
          'prev_hash',
          'hash'
        ]);
      }

      const verify = await runCli(ctx, ['verify', '--workspace', ctx.repo]);
      assert.strictEqual(verify.code, 0, verify.stderr);
      assert.ok(verify.stdout.includes(path.join('.codeloop', 'swarm.events.jsonl')), verify.stdout);
    } finally {
      ctx.cleanup();
    }
  });

  test('SW8: codeloop swarm --dry-run writes nothing and emits a single JSON document', async () => {
    const ctx = createRepo();
    try {
      const dir = ctx.repo;
      const before = treeHash(dir);
      const run = await runCli(ctx, [
        'swarm',
        ctx.milestone,
        '--dry-run',
        '--json',
        '--workspace',
        dir
      ]);
      assert.strictEqual(run.code, 0, run.stderr);
      const payload = JSON.parse(run.stdout);
      assert.strictEqual(payload.dryRun, true);
      assert.strictEqual(payload.dispatched.length, 0);
      assert.deepStrictEqual(payload.wouldDispatch, [612, 613]);
      assert.strictEqual(treeHash(dir), before);
      assert.strictEqual(fs.existsSync(path.join(dir, '.worktrees', '612')), false);
      assert.strictEqual(fs.existsSync(path.join(dir, '.codeloop', 'swarm.events.jsonl')), false);
    } finally {
      ctx.cleanup();
    }
  });

  test('SW9: codeloop phase run forwards the configured execution mode and rejects overrides outside the enum', async () => {
    const definition = makePhaseDefinition({
      id: 'phase-612',
      title: 'Phase 612 CLI',
      collectorBranch: 'phase/612-cli',
      baseBranch: 'main',
      milestone: { title: 'Swarm CLI' },
      issues: [
        { number: 612, rationale: 'a', mode: 'auto', risks: [] },
        { number: 613, rationale: 'b', mode: 'auto', risks: [] }
      ]
    });
    const ctx = createRepo({ phaseDefinition: definition });
    try {
      const run = await runCli(ctx, [
        'phase',
        'run',
        'phase-612',
        '--json',
        '--workspace',
        ctx.repo
      ]);
      assert.strictEqual(run.code, 0, run.stderr);
      const payload = JSON.parse(run.stdout);
      const forwardedMode = payload.mode;
      assert.strictEqual(forwardedMode, 'swarm');
      assert.strictEqual(payload.phaseId, 'phase-612');
      assert.strictEqual(payload.dispatched.length, 2);

      const invalid = await runCli(ctx, [
        'phase',
        'run',
        'phase-612',
        '--mode',
        'parallel',
        '--workspace',
        ctx.repo
      ]);
      assert.strictEqual(invalid.code, 1);
      assert.ok(invalid.stderr.includes('--mode'), invalid.stderr);
    } finally {
      ctx.cleanup();
    }
  });

  test('SW10: --mode is scoped to swarm and phase run and rejects invalid values', async () => {
    const ctx = createRepo();
    try {
      const refused = await runCli(ctx, ['status', '--mode', 'swarm', '--workspace', ctx.repo]);
      assert.strictEqual(refused.code, 1);
      assert.ok(refused.stderr.includes('--mode'));

      const invalidValue = await runCli(ctx, [
        'swarm',
        ctx.milestone,
        '--mode',
        'parallel',
        '--json',
        '--workspace',
        ctx.repo
      ]);
      assert.strictEqual(invalidValue.code, 1);
      assert.ok(invalidValue.stderr.includes('--mode'), invalidValue.stderr);

      const phaseStatus = await runCli(ctx, [
        'phase',
        'status',
        'phase-612',
        '--mode',
        'swarm',
        '--workspace',
        ctx.repo
      ]);
      assert.strictEqual(phaseStatus.code, 1);
      assert.ok(phaseStatus.stderr.includes('--mode'), phaseStatus.stderr);
    } finally {
      ctx.cleanup();
    }
  });

  test('fleet budget exhaustion via CLI halts dispatches and records FLEET_BUDGET_EXCEEDED', async () => {
    const ctx = createRepo({ tokenBudget: 100, seedTask612Tokens: 120 });
    try {
      const run = await runCli(ctx, [
        'swarm',
        ctx.milestone,
        '--json',
        '--workspace',
        ctx.repo
      ]);
      assert.strictEqual(run.code, 0, run.stderr);
      const payload = JSON.parse(run.stdout);
      assert.strictEqual(payload.dispatched.length, 0);
      assert.strictEqual(payload.budget.exceeded, true);
      assert.strictEqual(payload.budget.spentTokens, 120);
      const events = readEvents(ctx.repo);
      const exceeded = events.filter((event) => event.type === 'FLEET_BUDGET_EXCEEDED');
      assert.strictEqual(exceeded.length, 1);
      assert.strictEqual(exceeded[0].payload.tokenBudget, 100);
      assert.strictEqual(exceeded[0].payload.spentTokens, 120);
      assert.strictEqual(fs.existsSync(path.join(ctx.repo, '.worktrees', '613')), false);
      const verify = await runCli(ctx, ['verify', '--workspace', ctx.repo]);
      assert.strictEqual(verify.code, 0, verify.stderr);
      assert.ok(verify.stdout.includes('valid'), verify.stdout);
    } finally {
      ctx.cleanup();
    }
  });

  test('AGY_SUBAGENT=1 refuses swarm before any write', async () => {
    const ctx = createRepo();
    try {
      const before = treeHash(ctx.repo);
      const run = await runCli(
        ctx,
        ['swarm', ctx.milestone, '--json', '--workspace', ctx.repo],
        { AGY_SUBAGENT: '1' }
      );
      assert.strictEqual(run.code, 1);
      assert.ok(
        run.stderr.includes('Subagents are not permitted') ||
          run.stderr.includes('Zero Direct Root Mutation'),
        run.stderr
      );
      assert.strictEqual(treeHash(ctx.repo), before);
    } finally {
      ctx.cleanup();
    }
  });

  test('verify fails naming seq after editing the swarm event ledger', async () => {
    const ctx = createRepo();
    try {
      const run = await runCli(ctx, [
        'swarm',
        ctx.milestone,
        '--json',
        '--workspace',
        ctx.repo
      ]);
      assert.strictEqual(run.code, 0, run.stderr);
      const ledgerPath = path.join(ctx.repo, '.codeloop', 'swarm.events.jsonl');
      const lines = fs.readFileSync(ledgerPath, 'utf8').trimEnd().split('\n');
      const edited = JSON.parse(lines[1]);
      edited.stage = 'COMPLETED';
      lines[1] = JSON.stringify(edited);
      fs.writeFileSync(ledgerPath, `${lines.join('\n')}\n`);
      const verify = await runCli(ctx, ['verify', '--workspace', ctx.repo]);
      assert.notStrictEqual(verify.code, 0);
      assert.ok(`${verify.stdout}${verify.stderr}`.includes('seq 2'), verify.stderr);
    } finally {
      ctx.cleanup();
    }
  });
});
