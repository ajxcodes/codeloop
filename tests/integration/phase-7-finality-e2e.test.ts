/**
 * codeloop - Phase 7 finality end-to-end regression (issue #616, P7-E2E-1/2)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { makeSandbox } = require('../helpers/sandbox.ts');
const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const { seedTask } = require('../helpers/state-seed.ts');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const BIN = path.join(PROJECT_ROOT, 'bin', 'codeloop.js');
const ISSUE = 616;
const NOW = '2026-12-25T00:00:00.000Z';

function writeFinalityGhStub(binDir: string, milestone: string): void {
  const milestonesJson = JSON.stringify([{ number: 9, title: milestone }]);
  const issueJson = JSON.stringify({
    number: ISSUE,
    title: 'Phase 7 finality regression',
    body: '',
    state: 'OPEN',
    labels: [],
    milestone: { title: milestone }
  });
  const viewJson = JSON.stringify({
    number: ISSUE,
    title: 'Phase 7 finality regression',
    body: '',
    state: 'OPEN',
    labels: [],
    milestone: { title: milestone },
    comments: []
  });
  const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
  fs.writeFileSync(
    path.join(binDir, 'gh'),
    [
      '#!/bin/sh',
      'case "$*" in',
      `  *"milestones"*) printf '%s\\n' ${quote(milestonesJson)} ;;`,
      `  *"issue list"*) printf '%s\\n' ${quote(`[${issueJson}]`)} ;;`,
      `  *"issue view"*) printf '%s\\n' ${quote(viewJson)} ;;`,
      '  *) exit 1 ;;',
      'esac',
      ''
    ].join('\n'),
    { mode: 0o755 }
  );
}

function buildFinalityEnv(root: string, binDir: string): Record<string, string> {
  return {
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    HOME: root,
    AGY_SUBAGENT: ''
  };
}

describe('Phase 7 finality end-to-end contracts (issue #616)', () => {
  test('P7-E2E-1: codeloop verify passes over a complete lifecycle run and a swarm run', async () => {
    const sandbox = makeSandbox({
      prefix: 'codeloop-p7-finality-e2e-',
      dirName: 'repo',
      initialBranch: 'main',
      gitignore: ['.worktrees/'],
      seed: (dir: string) => {
        fs.mkdirSync(path.join(dir, '.codeloop'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'package.json'),
          '{"name":"p7-e2e-616","version":"0.8.0","scripts":{"test":"node --test"}}\n',
          'utf8'
        );
        fs.writeFileSync(path.join(dir, 'README.md'), 'seed\n', 'utf8');
        fs.writeFileSync(
          path.join(dir, '.codeloop', 'config.json'),
          `${JSON.stringify(
            {
              git: { baseBranch: 'main', remote: 'origin' },
              phase: {
                execution: {
                  mode: 'swarm',
                  maxConcurrentIssues: 1,
                  maxConcurrentSubagents: 2,
                  tokenBudget: 100000,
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
          )}\n`,
          'utf8'
        );
      },
      initialCommit: 'chore: seed'
    });
    const repo = sandbox.dir;
    const root = sandbox.root;
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    writeFinalityGhStub(binDir, 'Phase 7 Finality');
    sandbox.git(['remote', 'add', 'origin', 'https://github.com/example/p7-e2e.git']);

    const invoke = (args: readonly string[]) =>
      runCliInSandbox(args, {
        dir: repo,
        mode: 'subprocess',
        stripAnsi: true,
        env: buildFinalityEnv(root, binDir)
      });

    try {
      const plan = await invoke([
        'plan',
        '--issue',
        String(ISSUE),
        '--title',
        'Phase 7 finality regression',
        '--type',
        'implementation',
        '--skip-interview',
        '--workspace',
        repo
      ]);
      assert.strictEqual(plan.code, 0, `${plan.stdout}\n${plan.stderr}`);

      for (const args of [
        ['transition', 'APPROVAL', '--issue', String(ISSUE), '--workspace', repo],
        ['transition', 'IMPLEMENT', '--issue', String(ISSUE), '--no-worktree', '--workspace', repo]
      ]) {
        const run = await invoke(args);
        assert.strictEqual(run.code, 0, `${args.join(' ')}: ${run.stdout}\n${run.stderr}`);
      }

      fs.writeFileSync(path.join(repo, 'README.md'), 'implemented\n', 'utf8');
      const qualityGate = await invoke([
        'transition',
        'QUALITY_GATE',
        '--issue',
        String(ISSUE),
        '--workspace',
        repo
      ]);
      assert.strictEqual(qualityGate.code, 0, `${qualityGate.stdout}\n${qualityGate.stderr}`);

      const reportPath = path.join(root, 'report.txt');
      fs.writeFileSync(
        reportPath,
        [
          'GATE_REPORT_JSON:',
          '{"verdict":"PASSED","buildSystem":"node","buildStatus":"PASSED","testsStatus":"PASSED (1 passed)","testsPassed":1,"testsFailed":0,"durationMs":10,"executedCommands":["node --test"],"smokeProtocol":"NOT_DECLARED","notRun":[]}'
        ].join('\n') + '\n',
        'utf8'
      );
      const gateReport = await invoke([
        'gate-report',
        '--issue',
        String(ISSUE),
        '--report-file',
        reportPath,
        '--workspace',
        repo,
        '--json'
      ]);
      assert.strictEqual(gateReport.code, 0, `${gateReport.stdout}\n${gateReport.stderr}`);

      const reviewStage = await invoke([
        'transition',
        'REVIEW',
        '--issue',
        String(ISSUE),
        '--workspace',
        repo
      ]);
      assert.strictEqual(reviewStage.code, 0, `${reviewStage.stdout}\n${reviewStage.stderr}`);

      const verdictPath = path.join(root, 'verdict.txt');
      fs.writeFileSync(
        verdictPath,
        [
          'REVIEW_STATUS: APPROVED',
          'REVIEW_SUMMARY: Phase 7 finality e2e review',
          'AC_EVIDENCE:',
          '- SMOKE1: met — `README.md`'
        ].join('\n') + '\n',
        'utf8'
      );
      const review = await invoke([
        'review',
        '--issue',
        String(ISSUE),
        '--verdict-file',
        verdictPath,
        '--workspace',
        repo,
        '--json'
      ]);
      assert.strictEqual(review.code, 0, `${review.stdout}\n${review.stderr}`);
      const reviewPayload = JSON.parse(review.stdout);
      assert.strictEqual(reviewPayload.currentStage, 'COMMIT');

      const completed = await invoke([
        'transition',
        'COMPLETED',
        '--issue',
        String(ISSUE),
        '--workspace',
        repo
      ]);
      assert.strictEqual(completed.code, 0, `${completed.stdout}\n${completed.stderr}`);

      const swarm = await invoke([
        'swarm',
        'Phase 7 Finality',
        '--json',
        '--workspace',
        repo
      ]);
      assert.strictEqual(swarm.code, 0, `${swarm.stdout}\n${swarm.stderr}`);
      const swarmPayload = JSON.parse(swarm.stdout);
      assert.ok(Array.isArray(swarmPayload.dispatched), 'swarm payload must contain dispatched');
      assert.strictEqual(swarmPayload.dispatched.length, 1);
      const dispatched = swarmPayload.dispatched[0];
      assert.ok(
        String(dispatched.worktreePath).endsWith(path.join('.worktrees', String(ISSUE))),
        String(dispatched.worktreePath)
      );
      assert.ok(fs.existsSync(dispatched.worktreePath), dispatched.worktreePath);
      assert.ok(fs.existsSync(dispatched.workerCheckpointPath), dispatched.workerCheckpointPath);
      const swarmEventsPath = path.join(repo, '.codeloop', 'swarm.events.jsonl');
      assert.ok(fs.existsSync(swarmEventsPath), 'swarm events stream must exist');

      const verify = await invoke(['verify', '--workspace', repo]);
      assert.strictEqual(verify.code, 0, `${verify.stdout}\n${verify.stderr}`);
      assert.ok(
        verify.stdout.includes('ledger/tasks/616.jsonl'),
        `verify must name the task ledger:\n${verify.stdout}`
      );
      assert.ok(
        verify.stdout.includes('.codeloop/swarm.events.jsonl'),
        `verify must name the swarm events ledger:\n${verify.stdout}`
      );
      assert.ok(verify.stdout.includes('valid'), verify.stdout);

      const verifyIssue = await invoke([
        'verify',
        '--issue',
        String(ISSUE),
        '--workspace',
        repo
      ]);
      assert.strictEqual(verifyIssue.code, 0, `${verifyIssue.stdout}\n${verifyIssue.stderr}`);

      const lines = fs.readFileSync(swarmEventsPath, 'utf8').trimEnd().split('\n');
      assert.ok(lines.length >= 2, 'swarm events ledger must carry at least two events');
      const edited = JSON.parse(lines[1]);
      edited.stage = 'COMPLETED';
      lines[1] = JSON.stringify(edited);
      fs.writeFileSync(swarmEventsPath, `${lines.join('\n')}\n`, 'utf8');

      const tampered = await invoke(['verify', '--workspace', repo]);
      assert.notStrictEqual(tampered.code, 0, 'tampered swarm events ledger must fail verify');
      assert.ok(
        `${tampered.stdout}${tampered.stderr}`.includes('seq 2'),
        `${tampered.stdout}${tampered.stderr}`
      );
    } finally {
      sandbox.cleanup();
    }
  });

  test('P7-E2E-2: codeloop mcp serves the seven-tool JSON-RPC contract and routes status --simple to the child CLI', () => {
    const sandbox = makeSandbox({
      prefix: 'codeloop-p7-finality-mcp-',
      dirName: 'ws',
      initialBranch: 'main'
    });
    const ws = sandbox.dir;
    try {
      seedTask(ws, {
        issue: ISSUE,
        currentStage: 'AWAIT_CI',
        mode: 'standard',
        baseBranch: 'main',
        createdAt: NOW,
        updatedAt: NOW,
        history: [{ stage: 'AWAIT_CI', timestamp: NOW }],
        ciWatch: {
          headSha: 'sha',
          status: 'pending',
          checks: [],
          startedAt: NOW,
          completedAt: null,
          timedOut: false
        }
      });

      const frames = [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'p7-e2e', version: '1' }
          }
        },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'status', arguments: { issue: ISSUE, simple: true } }
        }
      ];
      const env = { ...process.env };
      delete env.AGY_SUBAGENT;
      env.HOME = sandbox.root;
      const res = spawnSync(process.execPath, [BIN, 'mcp', '--workspace', ws], {
        cwd: sandbox.root,
        encoding: 'utf8',
        input: `${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`,
        env,
        timeout: 20000
      });
      assert.strictEqual(res.status, 0, res.stderr);
      const rawLines = (res.stdout ?? '')
        .split('\n')
        .filter((line: string) => line.trim().length > 0);
      assert.ok(rawLines.length >= 3, res.stdout);
      const responses = rawLines.map((line: string) => JSON.parse(line));
      assert.ok(
        responses.every((response: any) => response && response.jsonrpc === '2.0'),
        'every stdout line must be JSON-RPC 2.0'
      );

      const list = responses.find((response: any) => response.id === 2);
      const names = list.result.tools.map((tool: any) => tool.name).sort();
      const expected = [
        'branch-info',
        'deviation',
        'gate-report',
        'next',
        'review',
        'status',
        'triage-list'
      ];
      assert.deepStrictEqual(names, expected);
      assert.ok(!names.includes('transition'));

      const call = responses.find((response: any) => response.id === 3);
      assert.strictEqual(call.result.isError, false, JSON.stringify(call));
      const doc = JSON.parse(call.result.content[0].text);
      assert.ok(doc.simple, 'status --simple payload must carry simple');
      assert.strictEqual(doc.simple.step, 'Check');
      assert.deepStrictEqual(
        doc.simple.steps.map((step: any) => step.name),
        ['Study', 'Build', 'Check', 'Ready']
      );
    } finally {
      sandbox.cleanup();
    }
  });
});
