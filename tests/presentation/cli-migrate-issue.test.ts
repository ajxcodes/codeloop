/**
 * codeloop - `migrate-issue` CLI surface (issue #557)
 *
 * TR-16..TR-19, TR-24: the flags parse into the option bag, a dry run prints
 * the plan and issues no write command, refusals are typed, help documents
 * the command, and the docs record the deprecation.
 *
 * The dry run runs the CLI IN PROCESS against an executable `gh` stub that
 * only answers the five read shapes and exits 1 for anything else — so a
 * write reaching `gh` fails the run instead of touching GitHub.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseArguments, printHelp } = require('../../dist/presentation/cli');
const { runCliInSandbox, captureStreams } = require('../helpers/cli-harness.ts');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

/** The log file the stub `gh` appends every invocation to. */
let activeGhLog = '';

function ghLog(): string {
  if (!activeGhLog || !fs.existsSync(activeGhLog)) return '';
  return fs.readFileSync(activeGhLog, 'utf8');
}

interface MigrateSandbox {
  readonly dir: string;
  readonly stubDir: string;
  readonly fixtures: string;
  readonly log: string;
}

const GH_STUB = `#!/bin/sh
echo "$*" >> "$GH_LOG"
case "$*" in
  "label list --repo ajxcodes/dest --limit 200 --json name")
    cat "$GH_FIXTURES/labels.json" ;;
  "api repos/ajxcodes/dest/milestones?state=all&per_page=100 --paginate")
    cat "$GH_FIXTURES/milestones.json" ;;
  "api repos/ajxcodes/dest/issues?state=all&per_page=100 --paginate --jq "*)
    cat "$GH_FIXTURES/issues.json" ;;
  "api repos/ajxcodes/dest/issues/"*"/comments"*)
    printf '%s\n' '[]' ;;
  "issue view 557 --repo ajxcodes/projects --json number,title,body,state,labels,milestone,comments")
    cat "$GH_FIXTURES/issue.json" ;;
  "api repos/ajxcodes/projects/issues/557/comments?per_page=100 --paginate")
    cat "$GH_FIXTURES/comments.json" ;;
  *)
    echo "fake gh: unsupported: $*" >&2
    exit 1 ;;
esac
`;

function makeMigrateSandbox(): MigrateSandbox {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-migrate-cli-'));
  const stubDir = path.join(dir, 'bin');
  const fixtures = path.join(dir, 'fixtures');
  fs.mkdirSync(stubDir, { recursive: true });
  fs.mkdirSync(fixtures, { recursive: true });

  const stub = path.join(stubDir, 'gh');
  fs.writeFileSync(stub, GH_STUB, { mode: 0o755 });

  fs.writeFileSync(
    path.join(fixtures, 'labels.json'),
    JSON.stringify([{ name: 'enhancement' }, { name: 'bug' }])
  );
  fs.writeFileSync(
    path.join(fixtures, 'milestones.json'),
    JSON.stringify([{ title: 'Phase 1: MVP' }])
  );
  fs.writeFileSync(path.join(fixtures, 'issues.json'), JSON.stringify([]));
  fs.writeFileSync(
    path.join(fixtures, 'issue.json'),
    JSON.stringify({
      number: 557,
      title: 'Seed the migration source',
      body: 'Body of 557.\n\nSee #161 for context.',
      state: 'OPEN',
      labels: [{ name: 'feature' }, { name: 'bug' }, { name: 'wontfix' }],
      milestone: null,
      comments: [
        {
          author: { login: 'octocat' },
          body: 'First comment.',
          createdAt: '2026-01-02T03:04:05Z'
        },
        {
          author: { login: 'hubot' },
          body: 'Second comment.',
          createdAt: '2026-01-03T04:05:06Z'
        }
      ]
    })
  );
  fs.writeFileSync(path.join(fixtures, 'comments.json'), JSON.stringify([]));

  const log = path.join(dir, 'gh-calls.log');
  activeGhLog = log;
  return { dir, stubDir, fixtures, log };
}

function sandboxEnv(sandbox: MigrateSandbox): Record<string, string | undefined> {
  return {
    AGY_SUBAGENT: undefined,
    PATH: `${sandbox.stubDir}${path.delimiter}${process.env.PATH ?? ''}`,
    GH_LOG: sandbox.log,
    GH_FIXTURES: sandbox.fixtures
  };
}

function runMigrate(
  sandbox: MigrateSandbox,
  args: readonly string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  return runCliInSandbox(args, {
    dir: sandbox.dir,
    env: sandboxEnv(sandbox),
    stripAnsi: true
  });
}

describe('migrate-issue CLI (issue #557)', () => {
  test('MIG-16: the migrate-issue flags parse into the option bag', () => {
    const parsed = parseArguments([
      'migrate-issue',
      '-i',
      '1,2',
      '-i',
      '3',
      '-d',
      'ajxcodes/dest',
      '--source',
      'ajxcodes/projects',
      '--map-label',
      'feature=enhancement',
      '--rewrite-ref',
      '#161=ajxcodes/projects#161',
      '--no-comments'
    ]);

    assert.deepStrictEqual(parsed.options.migrationIssues, ['1,2', '3']);
    assert.strictEqual(parsed.options.migrationDest, 'ajxcodes/dest');
    assert.strictEqual(parsed.options.migrationSource, 'ajxcodes/projects');
    assert.deepStrictEqual(parsed.options.migrationLabelMaps, ['feature=enhancement']);
    assert.deepStrictEqual(parsed.options.migrationRefRewrites, [
      '#161=ajxcodes/projects#161'
    ]);
    assert.deepStrictEqual([...parsed.unknownFlags], []);
    assert.strictEqual(parsed.options.migrationCopyComments, false);
  });

  test('MIG-17: a dry run prints the plan and issues no write command', async () => {
    const sandbox = makeMigrateSandbox();
    try {
      const run = await runMigrate(sandbox, [
        'migrate-issue',
        '-i',
        '557',
        '-d',
        'ajxcodes/dest',
        '--source',
        'ajxcodes/projects',
        '--milestone',
        'Phase 1: MVP',
        '--add-label',
        'enhancement',
        '--map-label',
        'feature=enhancement',
        '--rewrite-ref',
        '#161=ajxcodes/projects#161',
        '--dry-run'
      ]);

      assert.strictEqual(run.code, 0, run.stderr);
      assert.ok(run.stdout.includes('[migrate-issue] --dry-run'));
      assert.ok(run.stdout.includes('Migrated from ajxcodes/projects#557'));
      assert.ok(run.stdout.includes('would create a new issue and close the source'));
      assert.ok(!/^issue (create|comment|close)\b/m.test(ghLog()));
      assert.strictEqual(
        fs.existsSync(path.join(sandbox.dir, 'artifacts', 'plans')),
        false,
        'a dry run must not create a plan directory'
      );
    } finally {
      fs.rmSync(sandbox.dir, { recursive: true, force: true });
    }
  });

  test('MIG-32: a dry run finds a destination marker inside a >1 MiB filtered issue payload', async () => {
    const sandbox = makeMigrateSandbox();
    try {
      const entries = [
        {
          number: 42,
          body: 'Migrated from ajxcodes/projects#557\n\n' + 'x'.repeat(1024 * 1024 + 256 * 1024)
        }
      ];
      const payload = JSON.stringify(entries);
      assert.ok(Buffer.byteLength(payload, 'utf8') > 1024 * 1024);
      fs.writeFileSync(path.join(sandbox.fixtures, 'issues.json'), payload);
      const sourceIssue = JSON.parse(
        fs.readFileSync(path.join(sandbox.fixtures, 'issue.json'), 'utf8')
      );
      sourceIssue.comments = [];
      fs.writeFileSync(
        path.join(sandbox.fixtures, 'issue.json'),
        JSON.stringify(sourceIssue)
      );

      const run = await runMigrate(sandbox, [
        'migrate-issue',
        '-i',
        '557',
        '-d',
        'ajxcodes/dest',
        '--source',
        'ajxcodes/projects',
        '--keep-source',
        '--dry-run'
      ]);

      assert.strictEqual(run.code, 0, run.stderr);
      assert.ok(run.stdout.includes('[migrate-issue] --dry-run'));
      assert.ok(run.stdout.includes('already migrated to ajxcodes/dest#42 - skipping'));

      const log = ghLog();
      const issueCalls = log
        .split('\n')
        .filter((line) => line.includes('api repos/ajxcodes/dest/issues?state=all'));
      assert.ok(issueCalls.length >= 1, 'destination issues were never queried');
      assert.ok(issueCalls.every((line) => line.includes('--jq')));
      assert.ok(issueCalls.some((line) => line.includes('Migrated from ajxcodes/projects#557')));
      assert.ok(!/^issue (create|comment|close)\b/m.test(log));
    } finally {
      fs.rmSync(sandbox.dir, { recursive: true, force: true });
    }
  });

  test('MIG-18: --json, migration flags on another command, and a missing --dest are refused', async () => {
    const sandbox = makeMigrateSandbox();
    try {
      const jsonRun = await runMigrate(sandbox, ['migrate-issue', '--json']);
      assert.strictEqual(jsonRun.code, 1);
      assert.ok(jsonRun.stderr.includes('--json'));

      const scoped = await runMigrate(sandbox, [
        'status',
        '--dest',
        'ajxcodes/dest'
      ]);
      assert.strictEqual(scoped.code, 1);
      assert.ok(scoped.stderr.includes('--dest'));

      const missingDest = await runMigrate(sandbox, ['migrate-issue', '-i', '557']);
      assert.strictEqual(missingDest.code, 1);
      assert.ok(missingDest.stderr.includes('--dest'));
    } finally {
      fs.rmSync(sandbox.dir, { recursive: true, force: true });
    }
  });

  test('MIG-25: a migration value flag given without a value is refused', async () => {
    const sandbox = makeMigrateSandbox();
    try {
      for (const flag of ['--milestone', '--map-label']) {
        const run = await runMigrate(sandbox, [
          'migrate-issue',
          '-i',
          '557',
          '-d',
          'ajxcodes/dest',
          '--source',
          'ajxcodes/projects',
          flag,
          '--keep-source'
        ]);

        assert.strictEqual(run.code, 1);
        assert.ok(
          run.stderr.includes(`'${flag}' was provided without a value`),
          `expected a refusal naming ${flag}, got:\n${run.stderr}`
        );
      }

      assert.ok(
        !/^issue (create|comment|close)\b/m.test(ghLog()),
        'a valueless flag must be refused before any write'
      );
    } finally {
      fs.rmSync(sandbox.dir, { recursive: true, force: true });
    }
  });

  test('MIG-19: help documents the command and its flags', () => {
    const { stdout: help } = captureStreams(() => printHelp());
    assert.ok(help.includes('migrate-issue'));
    assert.match(help, /--map-label FROM=TO/);
    assert.match(help, /--keep-source/);
  });

  test('MIG-24: the skill and the README document the command and its deprecation', () => {
    const skill = fs.readFileSync(path.join(PROJECT_ROOT, 'skills', 'codeloop', 'SKILL.md'), 'utf8');
    const readme = fs.readFileSync(path.join(PROJECT_ROOT, 'README.md'), 'utf8');

    assert.ok(skill.includes('codeloop migrate-issue'));
    assert.ok(skill.includes('migrate.sh'));
    assert.ok(skill.includes('defaults to the current repository'));
    assert.ok(readme.includes('codeloop migrate-issue'));
  });
});
