/**
 * codeloop - CliTeaGateway Infrastructure Tests
 */

const { describe, test } = require('node:test');
const assert = require('node:assert');
const { CliTeaGateway } = require('../../dist/infrastructure/cli-tea-gateway');
const { VcsContextError } = require('../../dist/domain');

function recordTea(
  gateway: any,
  responder: (args: readonly string[]) => string
): string[][] {
  const calls: string[][] = [];
  gateway.runTeaArgs = (args: readonly string[]) => {
    calls.push([...args]);
    return responder(args);
  };
  return calls;
}

describe('CliTeaGateway issue operations', () => {
  test('CliTeaGateway reads issue description labels and comments from tea json', () => {
    const gateway = new CliTeaGateway();
    const calls = recordTea(gateway, () =>
      JSON.stringify({
        index: 577,
        title: 'Gitea issue',
        body: 'Body from Gitea',
        state: 'open',
        labels: ['phase:7', { name: 'priority:p1' }],
        milestone: { title: 'Phase 7' },
        comments: [
          {
            user: { login: 'tester' },
            body: 'hello',
            created: '2026-12-01T00:00:00Z'
          }
        ]
      })
    );

    const issue = gateway.fetchIssue(577, { repo: 'ether/repo' });

    assert.strictEqual(issue.title, 'Gitea issue');
    assert.strictEqual(issue.body, 'Body from Gitea');
    assert.strictEqual(issue.state, 'OPEN');
    assert.deepStrictEqual(issue.labels, ['phase:7', 'priority:p1']);
    assert.strictEqual(issue.comments[0].author, 'tester');
    assert.strictEqual(issue.comments[0].createdAt, '2026-12-01T00:00:00Z');
    assert.strictEqual(issue.milestone.title, 'Phase 7');
    assert.strictEqual(calls[0][0], 'issues');
    assert.strictEqual(calls[0][1], '577');
    assert.ok(calls[0].includes('--repo'));
  });

  test('CliTeaGateway fetchIssueStrict fails closed on missing or malformed state', () => {
    const gateway = new CliTeaGateway();
    let payload = JSON.stringify({
      index: 577,
      title: 'Missing state',
      body: 'No state field',
      labels: []
    });
    recordTea(gateway, () => payload);

    assert.strictEqual(gateway.fetchIssue(577, { repo: 'ether/repo' }).state, undefined);
    assert.throws(() => gateway.fetchIssueStrict(577, { repo: 'ether/repo' }), /state was not measured/);

    payload = JSON.stringify({
      index: 577,
      title: 'Measured state',
      body: 'Has state',
      state: 'open',
      labels: []
    });
    const strict = gateway.fetchIssueStrict(577, { repo: 'ether/repo' });
    assert.strictEqual(strict.state, 'OPEN');
  });

  test('CliTeaGateway applies labels with one argv element per label', () => {
    const gateway = new CliTeaGateway();
    const calls = recordTea(gateway, () => '');

    gateway.applyLabels(577, ['phase:7', 'needs review'], { repo: 'ether/repo' });

    assert.deepStrictEqual(calls[0], [
      'issues',
      'edit',
      '577',
      '--repo',
      'ether/repo',
      '--add-labels',
      'phase:7',
      '--add-labels',
      'needs review'
    ]);
  });

  test('CliTeaGateway commentOnIssue passes the body verbatim as argv', () => {
    const gateway = new CliTeaGateway();
    const calls = recordTea(gateway, () => '');
    const body = 'Automated `id` $(echo pwned) ; && | body';

    gateway.commentOnIssue(577, body, { repo: 'ether/repo' });

    assert.strictEqual(calls[0][0], 'comments');
    assert.strictEqual(calls[0][1], 'add');
    assert.strictEqual(calls[0][2], '577');
    assert.strictEqual(calls[0][calls[0].indexOf('--description') + 1], body);
  });

  test('CliTeaGateway closes an issue and lists issue comments', () => {
    const gateway = new CliTeaGateway();
    const calls = recordTea(gateway, (args) => {
      if (args[0] === 'issues' && args[1] === 'close') return '';
      if (args[0] === 'comments' && args[1] === 'list') {
        return JSON.stringify([
          {
            user: { login: 'tester' },
            body: 'hello',
            created: '2026-12-01T00:00:00Z'
          }
        ]);
      }
      throw new Error(`unexpected tea invocation: ${args.join(' ')}`);
    });

    gateway.closeIssue(577, { repo: 'ether/repo' });
    const comments = gateway.listIssueComments(577, { repo: 'ether/repo' });

    const closeCalls = calls.filter((args) => args[0] === 'issues' && args[1] === 'close');
    const listCall = calls.find((args) => args[0] === 'comments' && args[1] === 'list')!;
    assert.deepStrictEqual(closeCalls[0], ['issues', 'close', '577', '--repo', 'ether/repo']);
    assert.strictEqual(listCall[0], 'comments');
    assert.strictEqual(listCall[1], 'list');
    assert.strictEqual(comments[0].author, 'tester');
    assert.strictEqual(comments[0].body, 'hello');
    assert.strictEqual(comments[0].createdAt, '2026-12-01T00:00:00Z');
  });

  test('CliTeaGateway creates an issue and maps the returned url', () => {
    const gateway = new CliTeaGateway();
    const calls = recordTea(gateway, () => 'https://gitea.example/ether/repo/issues/577\n');

    const created = gateway.createIssue({
      repo: 'ether/repo',
      title: 'T',
      body: 'B',
      labels: ['bug'],
      milestone: 'M'
    });

    assert.deepStrictEqual(created, {
      number: 577,
      url: 'https://gitea.example/ether/repo/issues/577'
    });
    assert.strictEqual(calls[0][calls[0].indexOf('--description') + 1], 'B');
    assert.strictEqual(calls[0][calls[0].indexOf('--title') + 1], 'T');
    assert.ok(calls[0].includes('--milestone'));
  });

  test('CliTeaGateway maps pull request list and create payloads', () => {
    const gateway = new CliTeaGateway();
    recordTea(gateway, (args) => {
      if (args[0] === 'pulls' && args[1] === 'list') {
        return JSON.stringify([
          {
            index: 577,
            title: 'Task PR',
            body: 'Closes #577',
            state: 'open',
            base: 'main',
            head: 'task/577',
            headSha: 'sha-1',
            url: 'https://gitea.example/ether/repo/pulls/577',
            labels: ['phase:7'],
            merged: false
          }
        ]);
      }
      if (args[0] === 'pulls' && args[1] === 'create') {
        return 'https://gitea.example/ether/repo/pulls/577';
      }
      throw new Error(`unexpected tea invocation: ${args.join(' ')}`);
    });

    const pullRequests = gateway.listPullRequests({ repo: 'ether/repo' });
    const pr = pullRequests[0];
    const created = gateway.createPullRequest({
      repo: 'ether/repo',
      title: 'Task PR',
      body: 'Closes #577',
      baseBranch: 'main',
      headBranch: 'task/577'
    });

    assert.strictEqual(pr.number, 577);
    assert.strictEqual(pr.state, 'OPEN');
    assert.strictEqual(pr.headRefName, 'task/577');
    assert.strictEqual(pr.headRefOid, 'sha-1');
    assert.strictEqual(created.number, 577);
    assert.strictEqual(created.url, 'https://gitea.example/ether/repo/pulls/577');
  });

  test('CliTeaGateway reports tea failures as VcsContextError', () => {
    const gateway = new CliTeaGateway();
    gateway.runTeaArgs = () => {
      throw new Error('tea failed');
    };

    assert.throws(
      () => gateway.fetchIssueStrict(577, { repo: 'ether/repo' }),
      (err: unknown) => err instanceof VcsContextError
    );
    assert.ok(gateway.fetchIssue(577, { repo: 'ether/repo' }).error);
    assert.strictEqual(gateway.fetchIssue(577, { repo: 'ether/repo' }).state, undefined);
  });
});
