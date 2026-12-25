const { test, describe } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const BIN = path.join(PROJECT_ROOT, 'bin', 'codeloop.js');
const NOW = '2026-12-24T00:00:00.000Z';

function buildEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = { ...process.env, ...extra };
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) delete env[key];
  }
  return env;
}

function runMcp(
  workspaceDir: string,
  messages: readonly Record<string, unknown>[],
  extraEnv: Record<string, string | undefined> = {}
) {
  const input = messages.map((message) => JSON.stringify(message)).join('\n') + '\n';
  const res = spawnSync(process.execPath, [BIN, 'mcp', '--workspace', workspaceDir], {
    cwd: path.dirname(workspaceDir),
    encoding: 'utf8',
    input,
    env: buildEnv(extraEnv),
    timeout: 20000
  });
  const rawLines = (res.stdout ?? '').split('\n').filter((line: string) => line.trim().length > 0);
  const responses = rawLines.map((line: string) => JSON.parse(line));
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    responses
  };
}

function seedSnapshot(dir: string, issue: number, stage: string): void {
  const snapshot = {
    version: '1.0.0',
    currentStage: stage,
    mode: 'standard',
    issue,
    baseBranch: 'main',
    worktree: null,
    planDir: null,
    createdAt: NOW,
    updatedAt: NOW,
    history: [{ stage, timestamp: NOW }],
    pausedAtGate: null,
    pausedAtTimestamp: null,
    totalHumanWaitMs: 0
  };
  const file = path.join(dir, '.agyloop', 'tasks', `${issue}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
}

function hashTree(root: string): string {
  const lines: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a: any, b: any) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const rel = path.relative(root, full);
        const digest = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        lines.push(`${rel} ${digest}`);
      }
    }
  };
  walk(root);
  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
}

function initGit(dir: string): void {
  execFileSync('git', ['init', '-q', '-b', 'main', '.'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'smoke@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Smoke'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir });
}

describe('MCP subagent guard (issue #607)', () => {
  test('filing tools refuse inside a dispatched subagent session without mutating state', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-mcp-subagent-guard-'));
    const wsGate = path.join(root, 'ws-gate');
    const wsReview = path.join(root, 'ws-review');
    const wsImplement = path.join(root, 'ws-implement');
    const report = [
      'GATE_REPORT_JSON:',
      '{ "verdict": "PASSED", "buildSystem": "node", "buildStatus": "PASSED",',
      '  "testsStatus": "PASSED (12 passed)", "testsPassed": 12, "testsFailed": 0,',
      '  "durationMs": 1000, "executedCommands": ["npm test"],',
      '  "smokeProtocol": "NOT_DECLARED", "notRun": [] }'
    ].join('\n');
    const deviation = [
      'PLAN_DEVIATION:',
      '{ "planSection": "x", "planLiteral": "a", "implementedAssertion": "b", "reason": "smoke" }'
    ].join('\n');
    try {
      for (const [dir, stage] of [
        [wsGate, 'QUALITY_GATE'],
        [wsReview, 'REVIEW'],
        [wsImplement, 'IMPLEMENT']
      ] as const) {
        fs.mkdirSync(dir, { recursive: true });
        initGit(dir);
        seedSnapshot(dir, 607, stage);
      }

      const beforeHash = hashTree(root);
      const run = runMcp(
        wsImplement,
        [
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2024-11-05',
              capabilities: {},
              clientInfo: { name: 'test', version: '1' }
            }
          },
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'status', arguments: { issue: 607, workspace: wsImplement } }
          },
          {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: {
              name: 'gate-report',
              arguments: { issue: 607, workspace: wsGate, report }
            }
          },
          {
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: {
              name: 'review',
              arguments: {
                issue: 607,
                workspace: wsReview,
                reviewOutput: 'REVIEW_STATUS: APPROVED\nREVIEW_SUMMARY: ok'
              }
            }
          },
          {
            jsonrpc: '2.0',
            id: 5,
            method: 'tools/call',
            params: {
              name: 'deviation',
              arguments: { issue: 607, workspace: wsImplement, deviation }
            }
          }
        ],
        { AGY_SUBAGENT: '1' }
      );
      const afterHash = hashTree(root);

      assert.strictEqual(run.status, 0, run.stderr);
      const byId = new Map(run.responses.map((response: any) => [response.id, response]));
      const statusResponse = byId.get(2) as any;
      assert.strictEqual(statusResponse.result.isError, false, 'read-only status stays available');

      const filingResults = [byId.get(3), byId.get(4), byId.get(5)] as Array<{
        result: { isError: boolean; content: Array<{ type: string; text: string }> };
      }>;
      for (const filingResult of filingResults) {
        assert.strictEqual(filingResult.result.isError, true);
        assert.match(filingResult.result.content.map((item) => item.text).join('\n'), /Subagents are not permitted/);
      }
      assert.strictEqual(afterHash, beforeHash);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('read-only MCP tools remain available to a subagent and no transition tool is exposed', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-mcp-subagent-readonly-'));
    const ws = path.join(root, 'ws');
    try {
      fs.mkdirSync(ws, { recursive: true });
      initGit(ws);
      seedSnapshot(ws, 607, 'IMPLEMENT');

      const run = runMcp(
        ws,
        [
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2024-11-05',
              capabilities: {},
              clientInfo: { name: 'test', version: '1' }
            }
          },
          { jsonrpc: '2.0', id: 2, method: 'tools/list' },
          {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'status', arguments: { issue: 607 } }
          },
          {
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: { name: 'next', arguments: { issue: 607 } }
          },
          {
            jsonrpc: '2.0',
            id: 5,
            method: 'tools/call',
            params: { name: 'triage-list', arguments: { issue: 607 } }
          },
          {
            jsonrpc: '2.0',
            id: 6,
            method: 'tools/call',
            params: { name: 'transition', arguments: { issue: 607 } }
          }
        ],
        { AGY_SUBAGENT: '1' }
      );

      assert.strictEqual(run.status, 0, run.stderr);
      const byId = new Map(run.responses.map((response: any) => [response.id, response]));
      const toolsResponse = byId.get(2) as any;
      const statusResult = byId.get(3) as any;
      const nextResult = byId.get(4) as any;
      const triageResult = byId.get(5) as any;
      const transitionResult = byId.get(6) as any;
      const toolNames = toolsResponse.result.tools.map((tool: any) => tool.name);

      assert.strictEqual(statusResult.result.isError, false);
      assert.strictEqual(nextResult.result.isError, false, JSON.stringify(nextResult));
      assert.strictEqual(triageResult.result.isError, false, JSON.stringify(triageResult));
      assert.strictEqual(toolNames.includes('transition'), false);
      assert.strictEqual(transitionResult.error.code, -32602);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
