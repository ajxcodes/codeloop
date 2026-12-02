/**
 * codeloop - MigrateIssueUseCase (issue #557)
 *
 * TR-8..TR-15: dry run, a real migration, keep-source, idempotency, partial
 * recovery, milestone preflight, per-issue failures, capability refusal.
 *
 * The fixture uses the canonical stateful `FakeGitHubGateway` (one instance
 * carries the whole lifecycle) and the REAL `ManageIssueMigrationUseCase`, so
 * the source-close step is exercised rather than stubbed.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');

const {
  MigrateIssueUseCase,
  ManageIssueMigrationUseCase
} = require('../../dist/application');

const {
  FakeGitHubGateway,
  FakeIssueMigrationWorkspace
} = require('../helpers/fakes/index.ts');

const SOURCE = 'ajxcodes/projects';
const DEST = 'ajxcodes/dest';
const WORKSPACE = path.join(os.tmpdir(), 'codeloop-migrate-557');

function sourceIssue557(): Record<string, unknown> {
  return {
    title: 'Seed the migration source',
    body: 'Body of 557.\n\nSee #161 for context.',
    state: 'OPEN',
    labels: ['feature', 'bug', 'wontfix'],
    comments: [
      {
        author: 'octocat',
        body: 'First comment.',
        createdAt: '2026-01-02T03:04:05Z'
      },
      {
        author: 'hubot',
        body: 'Second comment.',
        createdAt: '2026-01-03T04:05:06Z'
      }
    ]
  };
}

function sourceIssue558(): Record<string, unknown> {
  return {
    title: 'Second migration source',
    body: 'Body of 558.',
    state: 'OPEN',
    labels: ['bug'],
    comments: [
      {
        author: 'octocat',
        body: 'First comment.',
        createdAt: '2026-02-02T03:04:05Z'
      }
    ]
  };
}

function makeGateway(overrides: Record<string, unknown> = {}): any {
  return new FakeGitHubGateway({
    currentRepo: SOURCE,
    destinationLabels: ['enhancement', 'bug'],
    destinationMilestones: ['Phase 1: MVP'],
    issuesByNumber: { 557: sourceIssue557() },
    ...overrides
  });
}

function numberedIssue(number: number): Record<string, unknown> {
  return {
    title: `Issue ${number}`,
    body: `Body of ${number}.`,
    state: 'OPEN',
    labels: [],
    comments: []
  };
}

function makeUseCase(gateway: any): {
  useCase: any;
  workspace: any;
  gateway: any;
} {
  const workspace = new FakeIssueMigrationWorkspace();
  const useCase = new MigrateIssueUseCase({
    githubGateway: gateway,
    workspace,
    sourceBookkeeper: new ManageIssueMigrationUseCase(gateway)
  });
  return { useCase, workspace, gateway };
}

function params(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sourceRepo: SOURCE,
    destRepo: DEST,
    issues: [557],
    workspaceDir: WORKSPACE,
    ...overrides
  };
}

describe('MigrateIssueUseCase (issue #557)', () => {
  test('MIG-8: a dry run reads the source and the destination and writes nothing', async () => {
    const { useCase, gateway } = makeUseCase(makeGateway());

    const result = await useCase.execute(params({ dryRun: true }));

    assert.strictEqual(result.outcomes[0].status, 'planned');
    assert.deepStrictEqual(gateway.calls.createIssue, []);
    assert.deepStrictEqual(gateway.calls.commentOnIssue, []);
    assert.deepStrictEqual(gateway.calls.closeIssue, []);
    assert.strictEqual(result.dryRun, true);
  });

  test('MIG-9: a real run creates the issue, copies attributed comments and closes the source', async () => {
    const { useCase, gateway } = makeUseCase(makeGateway());

    const result = await useCase.execute(
      params({
        milestone: 'Phase 1: MVP',
        addLabels: ['enhancement'],
        labelMaps: ['feature=enhancement']
      })
    );

    assert.strictEqual(result.outcomes[0].status, 'created');
    assert.strictEqual(result.outcomes[0].destIssueNumber, 101);
    assert.strictEqual(result.outcomes[0].commentsCopied, 2);
    assert.strictEqual(result.outcomes[0].sourceClosed, true);
    assert.deepStrictEqual(result.outcomes[0].labels, ['enhancement', 'bug']);
    assert.ok(
      gateway.createdIssues[0].body.startsWith('Migrated from ajxcodes/projects#557')
    );
    assert.ok(
      gateway.postedComments.some((c: any) =>
        c.comment.includes('> **@octocat** commented on 2026-01-02T03:04:05Z:')
      )
    );
    assert.ok(
      gateway.postedComments.some(
        (c: any) => c.comment === 'Migrated to https://github.com/ajxcodes/dest/issues/101'
      )
    );
  });

  test('MIG-10: keep-source closes nothing and posts no back-link', async () => {
    const { useCase, gateway } = makeUseCase(makeGateway());

    const result = await useCase.execute(params({ closeSource: false }));

    assert.deepStrictEqual(gateway.calls.closeIssue, []);
    assert.strictEqual(result.outcomes[0].sourceClosed, false);
    assert.ok(
      !gateway.postedComments.some((c: any) => c.comment.startsWith('Migrated to '))
    );
  });

  test('MIG-11: a completed migration is skipped on a re-run', async () => {
    const { useCase, gateway } = makeUseCase(makeGateway());
    await useCase.execute(params());

    gateway.calls.createIssue = [];
    gateway.calls.commentOnIssue = [];
    gateway.calls.closeIssue = [];

    const result = await useCase.execute(params());

    assert.strictEqual(result.outcomes[0].status, 'skipped');
    assert.deepStrictEqual(gateway.calls.createIssue, []);
    assert.deepStrictEqual(gateway.calls.commentOnIssue, []);
    assert.deepStrictEqual(gateway.calls.closeIssue, []);
  });

  test('MIG-12: a partial failure is reported and a re-run completes it without duplicates', async () => {
    const { useCase, gateway } = makeUseCase(makeGateway({ writeFailures: { commentOnIssue: 1 } }));

    const first = await useCase.execute(params());
    assert.strictEqual(first.outcomes[0].status, 'partial');
    assert.strictEqual(first.outcomes[0].failedStep, 'comments');
    assert.strictEqual(first.outcomes[0].destIssueNumber, 101);
    assert.deepStrictEqual(first.outcomes[0].sourceClosed, false);
    assert.strictEqual(first.failed, 1);

    const second = await useCase.execute(params());
    assert.strictEqual(second.outcomes[0].status, 'resumed');
    assert.strictEqual(gateway.createdIssues.length, 1);
    assert.strictEqual(second.outcomes[0].sourceClosed, true);
  });

  test('MIG-13: an unknown milestone is refused before any destination write', async () => {
    const { useCase, gateway } = makeUseCase(makeGateway());

    await assert.rejects(
      async () => useCase.execute(params({ milestone: 'Nope' })),
      (err: Error) => {
        assert.ok(/milestone 'Nope' does not exist in ajxcodes\/dest/.test(err.message));
        return true;
      }
    );
    assert.deepStrictEqual(gateway.calls.createIssue, []);
  });

  test('MIG-14: an inaccessible source issue is reported and the rest of the run continues', async () => {
    const { useCase } = makeUseCase(
      makeGateway({
        issuesByNumber: { 557: sourceIssue557(), 558: sourceIssue558() },
        strictFailsFor: [557]
      })
    );

    const result = await useCase.execute(params({ issues: [557, 558] }));

    assert.strictEqual(result.outcomes[0].status, 'failed');
    assert.strictEqual(result.outcomes[1].status, 'created');
    assert.strictEqual(result.failed, 1);
    assert.strictEqual(result.migrated, 1);
  });

  test('MIG-15: a gateway missing a required capability is refused, not degraded', async () => {
    const { useCase, gateway } = makeUseCase(makeGateway({ missingCapability: 'createIssue' }));

    await assert.rejects(
      async () => useCase.execute(params()),
      (err: Error) => {
        assert.ok(/createIssue/.test(err.message));
        return true;
      }
    );
    assert.deepStrictEqual(gateway.postedComments, []);
    assert.deepStrictEqual(gateway.createdIssues, []);
  });

  test('MIG-26: a marker prefix collision never resumes the wrong destination issue', async () => {
    // A destination for #10 must not satisfy the lookup for #1: the marker is
    // anchored to the first line, so `projects#1` is not a prefix match for
    // `projects#10`. A substring match would skip #1 as already migrated.
    const forward = makeUseCase(
      makeGateway({
        issuesByNumber: { 1: numberedIssue(1), 10: numberedIssue(10) },
        destinationIssues: [
          { number: 10, body: 'Migrated from ajxcodes/projects#10\n\n---\n\nBody of 10.' }
        ]
      })
    );

    const forwardResult = await forward.useCase.execute(
      params({ issues: [1], closeSource: false })
    );

    assert.strictEqual(forwardResult.outcomes[0].status, 'created');
    assert.strictEqual(forwardResult.outcomes[0].destIssueNumber, 101);
    assert.strictEqual(forward.gateway.createdIssues.length, 1);
    assert.ok(
      !forward.gateway.postedComments.some((comment: any) => comment.number === 10),
      'issue #1 must never comment on the #10 destination'
    );

    // And the reverse: a destination for #1 must not satisfy the lookup for #10.
    const reverse = makeUseCase(
      makeGateway({
        issuesByNumber: { 1: numberedIssue(1), 10: numberedIssue(10) },
        destinationIssues: [
          { number: 1, body: 'Migrated from ajxcodes/projects#1\n\n---\n\nBody of 1.' }
        ]
      })
    );

    const reverseResult = await reverse.useCase.execute(
      params({ issues: [10], closeSource: false })
    );

    assert.strictEqual(reverseResult.outcomes[0].status, 'created');
    assert.strictEqual(reverseResult.outcomes[0].destIssueNumber, 101);
    assert.strictEqual(reverse.gateway.createdIssues.length, 1);
  });
});
