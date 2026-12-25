/**
 * codeloop - CliGitHubGateway failed-check and failed-log gateway tests
 * (issue #578, TR-1 to TR-4)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CliGitHubGateway } = require('../../dist/infrastructure');

interface GhFixture {
  readonly cwd: string;
  readonly fixtureDir: string;
  readonly calls: () => string;
  write(name: string, content: string): void;
  touch(name: string): void;
}

function withGh(run: (fixture: GhFixture) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ci-failed-gh-'));
  const cwd = path.join(root, 'repo');
  const binDir = path.join(root, 'bin');
  const fixtureDir = path.join(root, 'fixtures');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(fixtureDir, { recursive: true });

  fs.writeFileSync(path.join(fixtureDir, 'pr-view.json'), JSON.stringify({ headRefOid: 'sha-head-1' }), 'utf8');
  fs.writeFileSync(path.join(fixtureDir, 'check-runs.json'), JSON.stringify({ check_runs: [] }), 'utf8');
  fs.writeFileSync(path.join(fixtureDir, 'status.json'), JSON.stringify({ statuses: [] }), 'utf8');
  fs.writeFileSync(path.join(fixtureDir, 'pr-list.json'), '[]', 'utf8');
  fs.writeFileSync(path.join(fixtureDir, 'run-log.txt'), '', 'utf8');

  const ghPath = path.join(binDir, 'gh');
  fs.writeFileSync(
    ghPath,
    [
      '#!/bin/sh',
      'set -eu',
      'DIR="${FAKE_GH_FIXTURES:?}"',
      'printf \'%s\\n\' "$*" >> "$DIR/calls.log"',
      'case "${1:-} ${2:-}" in',
      '  "pr view") cat "$DIR/pr-view.json" ;;',
      '  "pr list") cat "$DIR/pr-list.json" ;;',
      '  "api "*)',
      '    case "${2:-}" in',
      '      *check-runs*) cat "$DIR/check-runs.json" ;;',
      '      *status*)',
      '        if [ -f "$DIR/status-fail" ]; then printf \'status unavailable\\n\' >&2; exit 1; fi',
      '        cat "$DIR/status.json" ;;',
      '      *) printf \'{}\\n\' ;;',
      '    esac ;;',
      '  "run view") cat "$DIR/run-log.txt" ;;',
      '  *) printf \'[]\\n\' ;;',
      'esac',
      ''
    ].join('\n'),
    'utf8'
  );
  fs.chmodSync(ghPath, 0o755);

  const originalPath = process.env.PATH;
  const originalFixtures = process.env.FAKE_GH_FIXTURES;
  try {
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ''}`;
    process.env.FAKE_GH_FIXTURES = fixtureDir;
    const callsPath = path.join(fixtureDir, 'calls.log');
    run({
      cwd,
      fixtureDir,
      calls: () => (fs.existsSync(callsPath) ? fs.readFileSync(callsPath, 'utf8') : ''),
      write: (name: string, content: string) => fs.writeFileSync(path.join(fixtureDir, name), content, 'utf8'),
      touch: (name: string) => fs.writeFileSync(path.join(fixtureDir, name), '', 'utf8')
    });
  } finally {
    process.env.PATH = originalPath;
    if (originalFixtures === undefined) delete process.env.FAKE_GH_FIXTURES;
    else process.env.FAKE_GH_FIXTURES = originalFixtures;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('CliGitHubGateway CI failed checks (issue #578)', () => {
  test('CI gateway fetchFailedChecks reads current-head check-runs and filters conclusions', () => {
    withGh(({ cwd, calls, write }) => {
      write(
        'check-runs.json',
        JSON.stringify({
          total_count: 8,
          check_runs: [
            {
              id: 4242,
              name: 'unit-tests',
              status: 'completed',
              conclusion: 'failure',
              details_url: 'https://github.com/example/repo/actions/runs/777/job/888'
            },
            {
              id: 4243,
              name: 'timeout-job',
              status: 'completed',
              conclusion: 'timed_out',
              details_url: 'https://github.com/example/repo/actions/runs/777/job/889'
            },
            {
              id: 4244,
              name: 'needs-approval',
              status: 'completed',
              conclusion: 'action_required',
              html_url: 'https://github.com/example/repo/actions/runs/778/job/890'
            },
            { id: 4245, name: 'cancelled-job', status: 'completed', conclusion: 'cancelled' },
            { id: 4246, name: 'skipped-job', status: 'completed', conclusion: 'skipped' },
            { id: 4247, name: 'neutral-job', status: 'completed', conclusion: 'neutral' },
            { id: 4248, name: 'in-progress-job', status: 'in_progress', conclusion: null },
            { id: 4249, name: 'queued-job', status: 'queued', conclusion: null }
          ]
        })
      );
      const gateway = new CliGitHubGateway();
      const checks = gateway.fetchFailedChecks(578, { cwd, repo: 'example/repo' });

      assert.strictEqual(checks.length, 3);
      assert.deepStrictEqual(
        checks.map((check: any) => check.id),
        ['4242', '4243', '4244']
      );
      assert.ok(checks.every((check: any) => check.status === 'completed'));
      assert.ok(checks.every((check: any) => check.headSha === 'sha-head-1'));
      assert.strictEqual(checks[0].checkRunId, 4242);
      assert.strictEqual(checks[0].conclusion, 'failure');
      assert.strictEqual(
        checks[0].url,
        'https://github.com/example/repo/actions/runs/777/job/888'
      );
      assert.strictEqual(checks[0].runId, 777);
      assert.strictEqual(checks[2].url, 'https://github.com/example/repo/actions/runs/778/job/890');
      assert.strictEqual(checks[2].conclusion, 'action_required');

      const log = calls();
      assert.ok(log.includes('pr view 578'));
      assert.ok(log.includes('--json headRefOid'));
      assert.ok(
        log.includes('repos/example/repo/commits/sha-head-1/check-runs?per_page=100')
      );
    });
  });

  test('CI gateway fetchFailedChecks merges legacy commit statuses', () => {
    withGh(({ cwd, touch, write }) => {
      write(
        'check-runs.json',
        JSON.stringify({
          check_runs: [
            {
              id: 10,
              name: 'unit-tests',
              status: 'completed',
              conclusion: 'failure',
              details_url: 'https://github.com/example/repo/actions/runs/55/job/1'
            }
          ]
        })
      );
      write(
        'status.json',
        JSON.stringify({
          state: 'failure',
          statuses: [
            {
              context: 'ci/build',
              state: 'failure',
              target_url: 'https://ci.example/repo/1'
            },
            { context: 'Legacy Error', state: 'error', target_url: null },
            { context: 'ci/pass', state: 'success', target_url: 'https://ci.example/repo/2' }
          ]
        })
      );

      const gateway = new CliGitHubGateway();
      const checks = gateway.fetchFailedChecks(578, { cwd, repo: 'example/repo' });
      assert.deepStrictEqual(
        checks.map((check: any) => check.id),
        ['10', 'status-ci-build', 'status-legacy-error']
      );
      const legacy = checks.find((check: any) => check.id === 'status-ci-build');
      assert.ok(legacy);
      assert.strictEqual(legacy.name, 'ci/build');
      assert.strictEqual(legacy.conclusion, 'failure');
      assert.strictEqual(legacy.status, 'completed');
      assert.strictEqual(legacy.url, 'https://ci.example/repo/1');
      const legacyError = checks.find((check: any) => check.id === 'status-legacy-error');
      assert.strictEqual(legacyError.conclusion, 'failure');

      // A status API failure must not fail the check-run results.
      touch('status-fail');
      const onlyRuns = gateway.fetchFailedChecks(578, { cwd, repo: 'example/repo' });
      assert.deepStrictEqual(
        onlyRuns.map((check: any) => check.id),
        ['10']
      );
    });
  });

  test('CI gateway fetchCheckLog bounds failed log output and parses run id', () => {
    withGh(({ cwd, calls, write }) => {
      write('run-log.txt', 'x'.repeat(70000));
      const gateway = new CliGitHubGateway();
      const check = {
        id: '4242',
        checkRunId: 4242,
        runId: null,
        name: 'unit-tests',
        url: 'https://github.com/example/repo/actions/runs/777/job/888',
        status: 'completed',
        conclusion: 'failure',
        headSha: 'sha-head-1'
      };
      const result = gateway.fetchCheckLog(check, { cwd });
      assert.ok(result);
      assert.strictEqual(result.log.length <= 65536, true);
      assert.strictEqual(result.truncated, true);
      assert.strictEqual(result.bytes, Buffer.byteLength(result.log, 'utf8'));
      assert.ok(calls().includes('run view 777 --log-failed'));

      const noRunId = gateway.fetchCheckLog(
        { ...check, runId: null, url: 'https://example.invalid/no-run-here' },
        { cwd }
      );
      assert.strictEqual(noRunId, null);
    });
  });

  test('CI gateway findPullRequest preserves headRefOid', () => {
    withGh(({ cwd, calls, write }) => {
      write(
        'pr-list.json',
        JSON.stringify([
          {
            number: 578,
            title: 'Task #578',
            body: 'Closes #578',
            state: 'OPEN',
            baseRefName: 'main',
            headRefName: 'task/578',
            headRefOid: 'sha-head-1',
            url: 'https://github.com/example/repo/pull/578',
            mergedAt: null,
            labels: []
          }
        ])
      );
      const gateway = new CliGitHubGateway();
      const pr = gateway.findPullRequest({ issueNumber: 578, cwd, repo: 'example/repo' });
      assert.ok(pr);
      assert.strictEqual(pr.headRefOid, 'sha-head-1');
      assert.ok(calls().includes('headRefOid'));
    });
  });
});
