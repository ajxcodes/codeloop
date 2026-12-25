/**
 * codeloop - resolveGateVerification package verification tests
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveGateVerification } = require('../../dist/application');
const { FileBuildDetector } = require('../../dist/infrastructure');

const SANDBOXES: string[] = [];

afterEach(() => {
  for (const dir of SANDBOXES) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  SANDBOXES.length = 0;
});

describe('resolveGateVerification package verification', () => {
  test('RGV-WS1 resolveGateVerification runs the selected package verification commands', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-rgv-package-'));
    SANDBOXES.push(repo);
    fs.mkdirSync(path.join(repo, 'apps', 'api'), { recursive: true });

    const verification = await resolveGateVerification({
      projectRoot: repo,
      workspaceDir: repo,
      config: {
        models: { planner: 'pro', implementer: 'inherit', gate: 'flash_lite', reviewer: 'flash' },
        options: {
          commitAfter: false,
          gateTimeoutSeconds: 300,
          autoApproveInYolo: true,
          enableMcpInPlanner: true
        },
        verification: {
          gates: [
            'dotnet test projects/dotnet/App.csproj',
            'docker compose -f projects/compose/web.yml config'
          ]
        }
      } as any,
      buildDetector: new FileBuildDetector({ packagePath: 'apps/api' })
    });

    assert.deepStrictEqual(
      verification.commandPlan.commands.map((c: { command: string }) => c.command),
      ['dotnet test projects/dotnet/App.csproj', 'docker compose -f projects/compose/web.yml config']
    );
    assert.strictEqual(verification.commandPlan.source, 'config');
  });
});
