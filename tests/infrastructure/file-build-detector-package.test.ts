/**
 * codeloop - Package-scoped FileBuildDetector tests
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FileBuildDetector } = require('../../dist/infrastructure');

const SANDBOXES: string[] = [];

afterEach(() => {
  for (const dir of SANDBOXES) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  SANDBOXES.length = 0;
});

function writeFile(root: string, rel: string, content: string): void {
  const target = path.join(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

function commands(detected: { commands: readonly { command: string }[] }): string[] {
  return detected.commands.map((command) => command.command);
}

const BASE_CONFIG = {
  models: { planner: 'pro', implementer: 'inherit', gate: 'flash_lite', reviewer: 'flash' },
  options: {
    commitAfter: false,
    gateTimeoutSeconds: 300,
    autoApproveInYolo: true,
    enableMcpInPlanner: true
  }
};

describe('FileBuildDetector package scoping', () => {
  test('FBD-WS1 package-scoped detection emits only the selected package commands', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-detector-package-'));
    SANDBOXES.push(repo);
    writeFile(repo, 'package.json', JSON.stringify({ name: 'root', private: true }));
    writeFile(repo, 'pnpm-lock.yaml', '');
    writeFile(
      repo,
      'apps/web/package.json',
      JSON.stringify({ name: 'web', scripts: { typecheck: 'tsc --noEmit', test: 'jest' } })
    );
    writeFile(
      repo,
      'apps/api/package.json',
      JSON.stringify({ name: 'api', scripts: { test: 'node --test' } })
    );

    const detector = new FileBuildDetector({ packagePath: 'apps/web' });
    const detected = await detector.detect(repo);

    assert.deepStrictEqual(commands(detected), [
      'cd apps/web && pnpm run typecheck',
      'cd apps/web && pnpm test'
    ]);
  });

  test('FBD-WS2 package verification gates select pnpm filter, dotnet csproj and compose command sets', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-detector-package-'));
    SANDBOXES.push(repo);
    writeFile(repo, 'package.json', JSON.stringify({ name: 'root', private: true }));
    writeFile(repo, 'pnpm-lock.yaml', '');
    writeFile(
      repo,
      'apps/web/package.json',
      JSON.stringify({ name: 'web', scripts: { test: 'node --test' } })
    );
    writeFile(
      repo,
      'apps/api/package.json',
      JSON.stringify({ name: 'api', scripts: { test: 'dotnet test' } })
    );

    const webPlan = await new FileBuildDetector({ packagePath: 'apps/web' }).resolveCommandPlan(repo, {
      ...BASE_CONFIG,
      verification: { gates: ['pnpm --filter web test'] }
    } as any);
    const apiPlan = await new FileBuildDetector({ packagePath: 'apps/api' }).resolveCommandPlan(repo, {
      ...BASE_CONFIG,
      verification: {
        gates: [
          'dotnet test projects/dotnet/App.csproj',
          'docker compose -f projects/compose/web.yml config'
        ]
      }
    } as any);

    assert.strictEqual(webPlan.source, 'config');
    assert.deepStrictEqual(
      webPlan.commands.map((c: { command: string }) => c.command),
      ['pnpm --filter web test']
    );
    assert.deepStrictEqual(apiPlan.commands.map((c: { command: string }) => c.command), [
      'dotnet test projects/dotnet/App.csproj',
      'docker compose -f projects/compose/web.yml config'
    ]);
  });
});
