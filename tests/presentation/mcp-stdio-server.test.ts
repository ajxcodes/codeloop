const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const BIN = path.join(PROJECT_ROOT, 'bin', 'codeloop.js');
const NOW = '2026-12-24T00:00:00.000Z';

interface McpRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly responses: any[];
  readonly allJsonRpc: boolean;
}

function buildEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = { ...process.env, ...extra };
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) delete env[key];
  }
  return env;
}

function spawnCli(
  root: string,
  args: readonly string[],
  extraEnv: Record<string, string | undefined> = {}
) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: buildEnv(extraEnv),
    timeout: 20000
  });
}

function runMcp(
  workspaceDir: string,
  messages: readonly (string | Record<string, unknown>)[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {}
): McpRun {
  const input =
    messages.map((message) => (typeof message === 'string' ? message : JSON.stringify(message))).join('\n') +
    '\n';
  const res = spawnSync(process.execPath, [BIN, 'mcp', '--workspace', workspaceDir], {
    cwd: options.cwd ?? path.dirname(workspaceDir),
    encoding: 'utf8',
    input,
    env: buildEnv(options.env ?? {}),
    timeout: 20000
  });
  const rawLines = (res.stdout ?? '').split('\n').filter((line: string) => line.trim().length > 0);
  let allJsonRpc = rawLines.length > 0;
  const responses = rawLines.map((line: string) => {
    try {
      const parsed = JSON.parse(line);
      if (!parsed || parsed.jsonrpc !== '2.0') allJsonRpc = false;
      return parsed;
    } catch {
      allJsonRpc = false;
      return null;
    }
  });
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    responses,
    allJsonRpc
  };
}

function seedSnapshot(
  dir: string,
  issue: number,
  overrides: Record<string, unknown> = {}
): void {
  const stage = (overrides.currentStage as string | undefined) ?? 'PLAN';
  const snapshot: Record<string, unknown> = {
    version: '1.0.0',
    currentStage: stage,
    mode: 'standard',
    issue,
    milestoneTitle: null,
    baseBranch: 'main',
    worktree: null,
    planDir: null,
    triagePayload: null,
    triageDisposition: null,
    createdAt: NOW,
    updatedAt: NOW,
    history: [{ stage, timestamp: NOW }],
    pausedAtGate: null,
    pausedAtTimestamp: null,
    totalHumanWaitMs: 0,
    planRevisionCount: 0,
    implementToGateLoops: 0,
    reviewDispatchCount: 0,
    discoveryDispatchCount: 0,
    planDispatchCount: 0,
    implementationDispatchCount: 0,
    planEmptyParkCount: 0,
    ...overrides
  };
  const file = path.join(dir, '.agyloop', 'tasks', `${issue}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
}

function initGit(dir: string): void {
  execFileSync('git', ['init', '-q', '-b', 'main', '.'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'smoke@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Smoke'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir });
}

function makeTempRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('MCP stdio server (issue #607)', () => {
  test('initialize tools/list and ping follow the MCP stdio contract with stdout reserved for JSON-RPC', () => {
    const root = makeTempRoot('codeloop-mcp-stdio-init-');
    const ws = path.join(root, 'ws');
    try {
      fs.mkdirSync(ws, { recursive: true });
      const run = runMcp(ws, [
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
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { jsonrpc: '2.0', id: 3, method: 'ping' }
      ]);

      assert.strictEqual(run.status, 0, run.stderr);
      assert.strictEqual(run.responses.length, 3, 'notification must not produce a response');
      const init = run.responses.find((response: any) => response.id === 1);
      const list = run.responses.find((response: any) => response.id === 2);
      const ping = run.responses.find((response: any) => response.id === 3);
      const tools: any[] = list.result.tools;

      assert.strictEqual(init.result.serverInfo.name, 'codeloop');
      assert.strictEqual(init.result.protocolVersion, '2024-11-05');
      assert.deepStrictEqual(init.result.capabilities, { tools: {} });
      assert.deepStrictEqual(tools.map((tool) => tool.name).sort(), ['branch-info', 'deviation', 'gate-report', 'next', 'review', 'status', 'triage-list'].sort());
      assert.deepStrictEqual(ping.result, {});
      const everyStdoutLineIsJsonRpc = run.allJsonRpc;
      assert.strictEqual(everyStdoutLineIsJsonRpc, true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('protocol errors and notifications follow JSON-RPC 2.0', () => {
    const root = makeTempRoot('codeloop-mcp-stdio-protocol-');
    const ws = path.join(root, 'ws');
    try {
      fs.mkdirSync(ws, { recursive: true });
      const malformed = runMcp(ws, [
        '{"jsonrpc":"2.0","id":',
        { jsonrpc: '2.0', id: 2, method: 'unknown/method' },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'no-such-tool', arguments: {} }
        },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'status', arguments: { bogus: true } }
        },
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'next', arguments: { issue: '607' } }
        },
        {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'status', arguments: [] }
        },
        {
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'status' }
        }
      ]);

      assert.strictEqual(malformed.status, 0, malformed.stderr);
      const parseError = malformed.responses.find((response: any) => response.id === null);
      const unknownMethod = malformed.responses.find((response: any) => response.id === 2);
      const unknownTool = malformed.responses.find((response: any) => response.id === 3);

      assert.strictEqual(parseError.error.code, -32700);
      assert.strictEqual(unknownMethod.error.code, -32601);
      assert.strictEqual(unknownTool.error.code, -32602);
      for (const id of [4, 5, 6, 7]) {
        const response = malformed.responses.find((candidate: any) => candidate.id === id);
        assert.strictEqual(response.error.code, -32602, `id ${id} must be -32602`);
        assert.strictEqual(response.result, undefined);
      }

      const notifications = runMcp(ws, [
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        {
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: 1, reason: 'test' }
        }
      ]);
      assert.strictEqual(notifications.status, 0, notifications.stderr);
      const notificationResponseCount = notifications.responses.length;
      assert.strictEqual(notificationResponseCount, 0);
      assert.strictEqual(notifications.stdout, '');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('next returns the same JSON document as codeloop next --json', () => {
    const root = makeTempRoot('codeloop-mcp-stdio-next-');
    const wsMcp = path.join(root, 'ws-mcp');
    const wsCli = path.join(root, 'ws-cli');
    try {
      fs.mkdirSync(wsMcp, { recursive: true });
      fs.mkdirSync(wsCli, { recursive: true });
      // COMPLETED is a non-dispatchable directive: no runtime lease is acquired,
      // so the only workspace-dependent field is the path normalized below.
      seedSnapshot(wsMcp, 607, { currentStage: 'COMPLETED' });
      seedSnapshot(wsCli, 607, { currentStage: 'COMPLETED' });

      const mcpRun = runMcp(wsMcp, [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'next', arguments: { issue: 607, workspace: wsMcp } }
        }
      ], { cwd: root });
      assert.strictEqual(mcpRun.status, 0, mcpRun.stderr);
      const mcpResponse = mcpRun.responses.find((response: any) => response.id === 1);
      assert.strictEqual(mcpResponse.result.isError, false, JSON.stringify(mcpResponse));
      const mcpPayload = JSON.parse(mcpResponse.result.content[0].text);

      const cli = spawnCli(root, ['next', '--issue', '607', '--workspace', wsCli, '--json']);
      assert.strictEqual(cli.status, 0, cli.stderr);
      const cliPayload = JSON.parse(cli.stdout ?? '');

      const normalize = (value: any) =>
        JSON.parse(
          JSON.stringify(value)
            .split(wsMcp)
            .join('<WS>')
            .split(wsCli)
            .join('<WS>')
        );
      assert.deepStrictEqual(normalize(mcpPayload), normalize(cliPayload));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('next parity on a dispatchable checkpoint differs only in per-invocation lease runtime fields', () => {
    const root = makeTempRoot('codeloop-mcp-stdio-next-lease-');
    const wsMcp = path.join(root, 'ws-mcp');
    const wsCli = path.join(root, 'ws-cli');
    try {
      fs.mkdirSync(wsMcp, { recursive: true });
      fs.mkdirSync(wsCli, { recursive: true });
      seedSnapshot(wsMcp, 607, { currentStage: 'PLAN' });
      seedSnapshot(wsCli, 607, { currentStage: 'PLAN' });

      const mcpRun = runMcp(wsMcp, [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'next', arguments: { issue: 607, workspace: wsMcp } }
        }
      ], { cwd: root });
      const mcpResponse = mcpRun.responses.find((response: any) => response.id === 1);
      assert.strictEqual(mcpRun.status, 0, mcpRun.stderr);
      assert.strictEqual(mcpResponse.result.isError, false, JSON.stringify(mcpResponse));
      const mcpPayload = JSON.parse(mcpResponse.result.content[0].text);

      const cli = spawnCli(root, ['next', '--issue', '607', '--workspace', wsCli, '--json']);
      assert.strictEqual(cli.status, 0, cli.stderr);
      const cliPayload = JSON.parse(cli.stdout ?? '');

      const normalizeForParity = (value: any) =>
        JSON.parse(
          JSON.stringify(value)
            .split(wsMcp)
            .join('<WS>')
            .split(wsCli)
            .join('<WS>')
        );
      const maskRuntimeLease = (payload: any) => {
        if (!payload.lease) return payload;
        return {
          ...payload,
          lease: {
            ...payload.lease,
            leaseId: '<lease-id>',
            acquiredAt: '<lease-time>',
            expiresAt: '<lease-time>',
            expiresInSeconds: '<remaining>'
          }
        };
      };
      assert.deepStrictEqual(
        maskRuntimeLease(normalizeForParity(mcpPayload)),
        maskRuntimeLease(normalizeForParity(cliPayload))
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('status branch-info and triage-list return the same JSON documents as their CLI commands', () => {
    const root = makeTempRoot('codeloop-mcp-stdio-read-');
    const ws = path.join(root, 'ws');
    try {
      fs.mkdirSync(ws, { recursive: true });
      initGit(ws);
      seedSnapshot(ws, 607, { currentStage: 'PLAN' });

      const mcpRun = runMcp(ws, [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'status', arguments: { issue: 607 } }
        },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'branch-info', arguments: { issue: 607 } }
        },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'triage-list', arguments: { issue: 607 } }
        }
      ], { cwd: root });
      assert.strictEqual(mcpRun.status, 0, mcpRun.stderr);

      const mcpStatusResponse = mcpRun.responses.find((response: any) => response.id === 1);
      const mcpBranchResponse = mcpRun.responses.find((response: any) => response.id === 2);
      const mcpTriageResponse = mcpRun.responses.find((response: any) => response.id === 3);
      for (const response of [mcpStatusResponse, mcpBranchResponse, mcpTriageResponse]) {
        assert.strictEqual(response.result.isError, false, JSON.stringify(response));
      }
      const mcpStatus = JSON.parse(mcpStatusResponse.result.content[0].text);
      const mcpBranchInfo = JSON.parse(mcpBranchResponse.result.content[0].text);
      const mcpTriage = JSON.parse(mcpTriageResponse.result.content[0].text);

      const cliStatusRun = spawnCli(root, ['status', '--issue', '607', '--workspace', ws, '--json']);
      const cliBranchRun = spawnCli(root, ['branch-info', '--issue', '607', '--workspace', ws, '--json']);
      const cliTriageRun = spawnCli(root, ['triage', '--issue', '607', '--workspace', ws, '--json']);
      assert.strictEqual(cliStatusRun.status, 0, cliStatusRun.stderr);
      assert.strictEqual(cliBranchRun.status, 0, cliBranchRun.stderr);
      assert.strictEqual(cliTriageRun.status, 0, cliTriageRun.stderr);
      const cliStatus = JSON.parse(cliStatusRun.stdout ?? '');
      const cliBranchInfo = JSON.parse(cliBranchRun.stdout ?? '');
      const cliTriage = JSON.parse(cliTriageRun.stdout ?? '');

      assert.deepStrictEqual(mcpStatus, cliStatus);
      assert.deepStrictEqual(mcpBranchInfo, cliBranchInfo);
      assert.deepStrictEqual(mcpTriage, cliTriage);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('filing tools forward inline payloads and map nonzero exits to isError', () => {
    const root = makeTempRoot('codeloop-mcp-stdio-filing-');
    const ws = path.join(root, 'ws');
    const report = [
      'GATE_REPORT_JSON:',
      '{ "verdict": "PASSED", "buildSystem": "node", "buildStatus": "PASSED",',
      '  "testsStatus": "PASSED (12 passed)", "testsPassed": 12, "testsFailed": 0,',
      '  "durationMs": 1000, "executedCommands": ["npm test"],',
      '  "smokeProtocol": "NOT_DECLARED", "notRun": [] }'
    ].join('\n');
    const deviation = [
      'PLAN_DEVIATION:',
      '{ "planSection": "Test Register", "planLiteral": "a", "implementedAssertion": "b", "reason": "smoke" }'
    ].join('\n');
    try {
      fs.mkdirSync(ws, { recursive: true });
      initGit(ws);
      seedSnapshot(ws, 607, {
        currentStage: 'QUALITY_GATE',
        history: [{ stage: 'QUALITY_GATE', timestamp: NOW }]
      });
      seedSnapshot(ws, 608, {
        currentStage: 'IMPLEMENT',
        history: [{ stage: 'IMPLEMENT', timestamp: NOW }]
      });
      seedSnapshot(ws, 609, {
        currentStage: 'REVIEW',
        history: [{ stage: 'REVIEW', timestamp: NOW }]
      });
      const gateFile = path.join(ws, '.agyloop', 'tasks', '607.gate.json');

      const dryRun = runMcp(ws, [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'gate-report',
            arguments: { issue: 607, workspace: ws, dryRun: true, report }
          }
        }
      ], { cwd: root });
      assert.strictEqual(dryRun.status, 0, dryRun.stderr);
      const dryResponse = dryRun.responses.find((response: any) => response.id === 1);
      assert.strictEqual(dryResponse.result.isError, false, JSON.stringify(dryResponse));
      const dryPayload = JSON.parse(dryResponse.result.content[0].text);
      assert.strictEqual(dryPayload.dryRun, true);
      assert.strictEqual(dryPayload.recorded, false);
      assert.strictEqual(fs.existsSync(gateFile), false, 'dry run must not write gate evidence');

      const run = runMcp(ws, [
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
          params: { name: 'gate-report', arguments: { issue: 607, workspace: ws, report } }
        },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'deviation', arguments: { issue: 608, workspace: ws, deviation } }
        },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'review',
            arguments: {
              issue: 609,
              workspace: ws,
              reviewOutput: 'this is not a valid reviewer verdict'
            }
          }
        },
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'gate-report', arguments: { issue: 607, workspace: ws } }
        }
      ], { cwd: root });
      assert.strictEqual(run.status, 0, run.stderr);
      const byId = new Map(run.responses.map((response: any) => [response.id, response]));
      const gateResult = byId.get(2) as any;
      const deviationResult = byId.get(3) as any;
      const reviewResult = byId.get(4) as any;
      const refused = byId.get(5) as any;

      assert.strictEqual(gateResult.result.isError, false);
      assert.strictEqual(JSON.parse(gateResult.result.content[0].text).recorded, true);
      assert.ok(fs.existsSync(gateFile), 'real gate-report must record evidence');

      assert.strictEqual(deviationResult.result.isError, false, JSON.stringify(deviationResult));
      const deviationPayload = JSON.parse(deviationResult.result.content[0].text);
      assert.strictEqual(deviationPayload.recorded, true);
      assert.strictEqual(deviationPayload.planDeviations.length, 1);

      assert.strictEqual(reviewResult.result.isError, true, JSON.stringify(reviewResult));
      assert.match(
        reviewResult.result.content.map((item: any) => item.text).join('\n'),
        /Reviewer verdict could not be parsed/
      );

      assert.strictEqual(refused.result.isError, true);
      assert.match(
        refused.result.content.map((item: any) => item.text).join('\n'),
        /no report supplied/
      );
      assert.strictEqual(refused.result.content[0].text, '');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
