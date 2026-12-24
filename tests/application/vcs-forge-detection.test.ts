/**
 * codeloop - Gitea forge detection tests (issue #577)
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { InitProjectUseCase } = require('../../dist/application');
const { FileProjectScaffolder } = require('../../dist/infrastructure');

describe('VCS forge detection', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-init-gitea-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('InitProjectUseCase detects gitea remote as gitea forge', async () => {
    const commands: Record<string, { stdout: string; exitCode?: number }> = {
      'git remote': { stdout: 'origin\n' },
      'git symbolic-ref refs/remotes/origin/HEAD': {
        stdout: 'refs/remotes/origin/main\n'
      },
      'git remote get-url origin': { stdout: 'https://gitea.ether.local/ether/repo.git\n' }
    };
    const useCase = new InitProjectUseCase({
      commandExecutor: {
        execute: async (cmd: string) => {
          const stub = commands[cmd];
          const exitCode = stub ? (stub.exitCode ?? 0) : 1;
          return {
            command: cmd,
            exitCode,
            stdout: exitCode === 0 ? stub?.stdout || '' : '',
            stderr: '',
            combinedOutput: '',
            durationMs: 0,
            timedOut: false
          };
        }
      },
      buildDetector: {
        detect: async () => ({
          workspaceDir: dir,
          ecosystems: ['node'],
          primaryEcosystem: 'node',
          commands: []
        })
      },
      scaffolder: new FileProjectScaffolder(),
      confirmationPrompt: { confirm: async () => false }
    });

    const res = await useCase.execute({ workspaceDir: dir, yes: true });

    assert.strictEqual(res.config.git.forge, 'gitea');
    assert.strictEqual(JSON.parse(fs.readFileSync(res.configPath, 'utf8')).git.forge, 'gitea');
  });
});
