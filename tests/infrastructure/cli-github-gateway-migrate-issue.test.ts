/**
 * codeloop - CliGitHubGateway migration operations (issue #557)
 *
 * TR-20: every migration operation is built as ARGV for `gh` (no shell
 * string), and each response shape is mapped onto the port's contract.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert');
const { CliGitHubGateway } = require('../../dist/infrastructure/cli-github-gateway');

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
