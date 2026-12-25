/**
 * codeloop - CliGitHubGateway migration operations (issue #557)
 *
 * TR-20: every migration operation is built as ARGV for `gh` (no shell
 * string), and each response shape is mapped onto the port's contract.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  CliGitHubGateway,
  GH_API_MAX_BUFFER_BYTES
} = require('../../dist/infrastructure/cli-github-gateway');
const { GitHubContextError } = require('../../dist/domain');

const POSIX_ONLY = process.platform === 'win32' ? { skip: 'POSIX-only test' } : {};

function recorder(
  gateway: any,
  responder: (args: readonly string[]) => string
): string[][] {
  const argv: string[][] = [];
  gateway.runGhArgs = (args: readonly string[]) => {
    argv.push([...args]);
    return responder(args);
  };
  return argv;
}

describe('CliGitHubGateway migrate-issue operations (issue #557)', () => {
  test('MIG-20: the gateway builds argv-only gh commands for the migration operations', () => {
    const gateway = new CliGitHubGateway();

    const argv = recorder(gateway, (args) => {
      if (args[0] === 'issue' && args[1] === 'create') {
        return 'https://github.com/ajxcodes/dest/issues/7';
      }
      if (args[0] === 'label') {
        return JSON.stringify([{ name: 'bug' }]);
      }
      if (args[0] === 'api') {
        const url = String(args[1]);
        if (url.includes('/milestones')) {
          return JSON.stringify([{ title: 'M' }]);
        }
        if (url.includes('/comments')) {
          return JSON.stringify([
            {
              user: { login: 'octocat' },
              body: 'hi',
              created_at: '2026-01-02T03:04:05Z'
            }
          ]);
        }
        return JSON.stringify([
          { number: 1, body: 'unrelated' },
          { number: 2, body: 'Migrated from a/b#1', pull_request: { url: 'x' } },
          { number: 7, body: 'Migrated from a/b#1\n\n---\n\nbody' }
        ]);
      }
      throw new Error(`unexpected gh invocation: ${args.join(' ')}`);
    });

    const created = gateway.createIssue({
      repo: 'ajxcodes/dest',
      title: 'T',
      body: 'B',
      labels: ['bug'],
      milestone: 'M'
    });

    assert.deepStrictEqual(argv[0], [
      'issue',
      'create',
      '--repo',
      'ajxcodes/dest',
      '--title',
      'T',
      '--body',
      'B',
      '--label',
      'bug',
      '--milestone',
      'M'
    ]);
    assert.deepStrictEqual(created, {
      number: 7,
      url: 'https://github.com/ajxcodes/dest/issues/7'
    });

    assert.strictEqual(
      gateway.findIssueByBodyMarker('Migrated from a/b#1', { repo: 'ajxcodes/dest' }),
      7
    );
    assert.deepStrictEqual(gateway.listLabels({ repo: 'ajxcodes/dest' }), ['bug']);
    assert.deepStrictEqual(gateway.listMilestones({ repo: 'ajxcodes/dest' }), ['M']);
    assert.deepStrictEqual(gateway.listIssueComments(3, { repo: 'a/b' }), [
      { author: 'octocat', body: 'hi', createdAt: '2026-01-02T03:04:05Z' }
    ]);

    // Every migration call is an argv array: no shell string was built.
    for (const call of argv) {
      assert.ok(Array.isArray(call), 'every gh invocation must be argv-only');
    }
  });

  test('MIG-28: the marker lookup sends a JSON-escaped anchored jq filter as one argv element', () => {
    const gateway = new CliGitHubGateway();
    const marker = 'Migrated from a/b#1 "quoted" `backtick` $(id)';
    const argv = recorder(gateway, (args) => {
      if (args[0] === 'api') {
        return '[]';
      }
      throw new Error(`unexpected gh invocation: ${args.join(' ')}`);
    });

    assert.strictEqual(
      gateway.findIssueByBodyMarker(marker, { repo: 'ajxcodes/dest' }),
      null
    );

    assert.strictEqual(argv.length, 1);
    const args = argv[0];
    assert.ok(Array.isArray(args), 'the invocation must be an argv array');
    assert.ok(args.includes('--jq'), 'the lookup must pass a server-side jq filter');
    const filter = args[args.indexOf('--jq') + 1];
    assert.ok(filter.includes(JSON.stringify(marker)), 'filter must carry the JSON-escaped marker');
    assert.ok(filter.includes('pull_request == null'), 'filter must exclude PR entries');
    assert.ok(filter.includes('=='), 'filter must match an exact marker body');
    assert.ok(filter.includes('startswith'), 'filter must anchor to the first line');
    assert.strictEqual(
      args.filter((arg: string) => arg.includes(JSON.stringify(marker))).length,
      1,
      'the JSON-escaped marker must stay inside the single jq argv element'
    );
  });

  test(
    'MIG-29: findIssueByBodyMarker finds the marker inside a filtered payload larger than Node\'s default 1 MiB buffer',
    POSIX_ONLY,
    () => {
      const gateway = new CliGitHubGateway();
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-gh-619-'));
      const stdoutFile = path.join(workDir, 'gh-stdout.json');
      const origPath = process.env.PATH || '';
      try {
        const entries = [
          {
            number: 42,
            body: 'Migrated from a/b#7\n\n' + 'x'.repeat(1024 * 1024)
          }
        ];
        const payload = JSON.stringify(entries);
        assert.ok(Buffer.byteLength(payload, 'utf8') > 1024 * 1024);
        fs.writeFileSync(stdoutFile, payload);

        const script = ['#!/bin/sh', 'cat "$GH_STDOUT_FILE"', 'exit 0'].join('\n');
        fs.writeFileSync(path.join(workDir, 'gh'), script, { mode: 0o755 });
        process.env.PATH = `${workDir}${path.delimiter}${origPath}`;
        process.env.GH_STDOUT_FILE = stdoutFile;

        assert.strictEqual(
          gateway.findIssueByBodyMarker('Migrated from a/b#7', { repo: 'ajxcodes/dest' }),
          42
        );
        assert.strictEqual(
          gateway.findIssueByBodyMarker('Migrated from a/b#70', { repo: 'ajxcodes/dest' }),
          null,
          'a prefix collision must not match'
        );
      } finally {
        process.env.PATH = origPath;
        delete process.env.GH_STDOUT_FILE;
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
  );

  test('MIG-30: runGhArgs sets an explicit bounded maxBuffer and names buffer overflow errors', () => {
    const cp = require('node:child_process');
    const orig = cp.execFileSync;
    const calls: Array<{ file: string; args: string[]; opts: any }> = [];
    cp.execFileSync = (file: string, args: string[], opts: any) => {
      calls.push({ file, args, opts });
      return '';
    };
    try {
      const gateway = new CliGitHubGateway();
      gateway.runGhArgs(['api', 'repos/ajxcodes/dest/milestones'], { cwd: '/tmp' });

      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].opts.maxBuffer, GH_API_MAX_BUFFER_BYTES);
      assert.ok(GH_API_MAX_BUFFER_BYTES > 1024 * 1024);

      cp.execFileSync = () => {
        const err = new Error('spawnSync gh ENOBUFS') as Error & { code?: string };
        err.code = 'ENOBUFS';
        throw err;
      };

      assert.throws(
        () =>
          gateway.runGhArgs(
            ['api', 'repos/ajxcodes/dest/issues?state=all&per_page=100', '--paginate'],
            { cwd: '/tmp' }
          ),
        (err: any) => {
          assert.ok(err instanceof GitHubContextError);
          assert.strictEqual(err.code, 'ERR_GITHUB_CONTEXT');
          assert.ok(err.operation.includes('runGhArgs'));
          assert.ok(err.operation.includes('gh output exceeded'));
          assert.strictEqual(err.details.maxBufferBytes, GH_API_MAX_BUFFER_BYTES);
          assert.ok(err.message.includes('GitHub context error'));
          assert.ok(err.message.includes(`${GH_API_MAX_BUFFER_BYTES}-byte buffer`));
          return true;
        }
      );
    } finally {
      cp.execFileSync = orig;
    }
  });

  test('MIG-27: the marker lookup is anchored to the first line', () => {
    const gateway = new CliGitHubGateway();
    recorder(gateway, (args) => {
      if (args[0] === 'api') {
        return JSON.stringify([
          { number: 10, body: 'Migrated from a/b#10\n\n---\n\nbody' },
          { number: 7, body: 'Migrated from a/b#1\n\n---\n\nbody' },
          { number: 8, body: 'Migrated from a/b#2' }
        ]);
      }
      throw new Error(`unexpected gh invocation: ${args.join(' ')}`);
    });

    // `a/b#1` is a PREFIX of `a/b#10`; a substring match would return 10.
    assert.strictEqual(
      gateway.findIssueByBodyMarker('Migrated from a/b#1', { repo: 'ajxcodes/dest' }),
      7
    );
    assert.strictEqual(
      gateway.findIssueByBodyMarker('Migrated from a/b#10', { repo: 'ajxcodes/dest' }),
      10
    );
    assert.strictEqual(
      gateway.findIssueByBodyMarker('Migrated from a/b#2', { repo: 'ajxcodes/dest' }),
      8
    );
  });
});
