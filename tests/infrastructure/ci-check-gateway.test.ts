/**
 * codeloop - CliGitHubGateway.fetchCheckStatus tests (issue #575, TR-25/TR-26)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CliGitHubGateway } = require('../../dist/infrastructure');

function makeGhFixture(
  catalog: string,
  exitCode: string,
  cwd: string
): { binDir: string; logPath: string; checksPath: string } {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-gh-fixture-'));
  const logPath = path.join(binDir, 'calls.log');
  const checksPath = path.join(cwd, 'checks.json');
  fs.writeFileSync(checksPath, catalog, 'utf8');
  const ghPath = path.join(binDir, 'gh');
  fs.writeFileSync(
    ghPath,
    [
      '#!/bin/sh',
      'printf \'%s\\n\' "$*" >> "$GH_LOG"',
      'cat "$GH_CHECKS"',
      'exit "${GH_EXIT:-0}"',
      ''
    ].join('\n'),
    'utf8'
  );
  fs.chmodSync(ghPath, 0o755);
  return { binDir, logPath, checksPath };
}

function withGh(
  catalog: string,
  exitCode: string,
  run: (ctx: {
    gateway: InstanceType<typeof CliGitHubGateway>;
    cwd: string;
    logPath: string;
    log: () => string;
  }) => void
): void {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-checks-cwd-'));
  const { binDir, logPath, checksPath } = makeGhFixture(catalog, exitCode, cwd);
  const originalPath = process.env.PATH;
  const originalLog = process.env.GH_LOG;
  const originalChecks = process.env.GH_CHECKS;
  const originalExit = process.env.GH_EXIT;
  try {
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ''}`;
    process.env.GH_LOG = logPath;
    process.env.GH_CHECKS = checksPath;
    process.env.GH_EXIT = exitCode;
    const gateway = new CliGitHubGateway();
    run({
      gateway,
      cwd,
      logPath,
      log: () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '')
    });
  } finally {
    process.env.PATH = originalPath;
    if (originalLog === undefined) delete process.env.GH_LOG;
    else process.env.GH_LOG = originalLog;
    if (originalChecks === undefined) delete process.env.GH_CHECKS;
    else process.env.GH_CHECKS = originalChecks;
    if (originalExit === undefined) delete process.env.GH_EXIT;
    else process.env.GH_EXIT = originalExit;
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

describe('CliGitHubGateway.fetchCheckStatus (issue #575)', () => {
  test('fetchCheckStatus invokes gh pr checks json and optional required flag', () => {
    withGh(
      JSON.stringify([
        {
          bucket: 'pass',
          name: 'unit-tests',
          state: 'SUCCESS',
          link: 'https://github.com/example/repo/runs/1',
          completedAt: '2026-12-01T00:00:00.000Z'
        },
        {
          bucket: 'fail',
          name: 'lint',
          state: 'FAILURE',
          link: 'https://github.com/example/repo/runs/2',
          completedAt: '2026-12-01T00:01:00.000Z'
        }
      ]),
      '0',
      ({ gateway, cwd, log }) => {
        const checks = gateway.fetchCheckStatus(575, { cwd, requiredOnly: true });

        assert.strictEqual(checks.length, 2);
        assert.ok(log().includes('--required'));
        assert.ok(log().includes('pr checks 575'));
        assert.ok(log().includes('bucket,name,state,link,completedAt'));
        assert.ok(checks[0].bucket.length > 0);
      }
    );
  });

  test('fetchCheckStatus parses failed checks and throws on invalid gh output', () => {
    withGh(
      JSON.stringify([
        {
          bucket: 'fail',
          name: 'unit-tests',
          state: 'FAILURE',
          link: 'https://github.com/example/repo/runs/1',
          completedAt: '2026-12-01T00:00:00.000Z'
        }
      ]),
      '1',
      ({ gateway, cwd }) => {
        const failed = gateway.fetchCheckStatus(575, { cwd });
        assert.strictEqual(failed[0].bucket, 'fail');

        fs.writeFileSync(process.env.GH_CHECKS as string, 'not json', 'utf8');
        assert.throws(
          () => gateway.fetchCheckStatus(575, { cwd }),
          /fetchCheckStatus/
        );
      }
    );
  });
});
