/**
 * codeloop - Cross-repo issue migration domain vocabulary (issue #557)
 *
 * TR-1..TR-7: the marker/attribution/back-link templates, the Bash-parity
 * label mapping/filtering rule, the ordered reference rewrites, the typed
 * validation errors, the comment dedupe round-trip and the plan slug.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  formatMigrationMarker,
  formatMigrationBackLink,
  formatMigratedComment,
  hasCommentMigrationMarker,
  buildMigratedIssueBody,
  applyReferenceRewrites,
  parseLabelMapping,
  parseRefRewrite,
  parseIssueList,
  selectMigrationLabels,
  migrationPlanSlug,
  planSlugBounded
} = require('../../dist/domain');

describe('issue migration vocabulary (issue #557)', () => {
  test('MIG-1: the marker, attribution and back-link templates are stable', () => {
    assert.strictEqual(
      formatMigrationMarker('ajxcodes/projects', 557),
      'Migrated from ajxcodes/projects#557'
    );
    assert.strictEqual(
      formatMigrationBackLink('https://github.com/ajxcodes/dest/issues/101'),
      'Migrated to https://github.com/ajxcodes/dest/issues/101'
    );
    assert.ok(
      formatMigratedComment(
        { author: 'octocat', body: 'hello', createdAt: '2026-01-02T03:04:05Z' },
        'ajxcodes/projects',
        557,
        0
      ).includes('> **@octocat** commented on 2026-01-02T03:04:05Z:')
    );
  });

  test('MIG-2: label mapping rewrites then filters against the destination vocabulary', () => {
    assert.deepStrictEqual(
      selectMigrationLabels({
        sourceLabels: ['feature', 'bug', 'wontfix'],
        addLabels: [],
        destLabels: ['enhancement', 'bug'],
        labelMaps: [{ from: 'feature', to: 'enhancement' }]
      }),
      { applied: ['enhancement', 'bug'], skipped: ['wontfix'] }
    );
    assert.deepStrictEqual(
      selectMigrationLabels({
        sourceLabels: ['feature'],
        addLabels: [],
        destLabels: ['enhancement'],
        labelMaps: [{ from: 'feature', to: 'missing' }]
      }),
      { applied: [], skipped: ['missing'] }
    );
  });

  test('MIG-3: add-label values are filtered and deduped without mapping', () => {
    assert.deepStrictEqual(
      selectMigrationLabels({
        sourceLabels: ['feature'],
        addLabels: ['enhancement', 'enhancement', 'nope'],
        destLabels: ['enhancement'],
        labelMaps: [{ from: 'feature', to: 'enhancement' }]
      }),
      { applied: ['enhancement'], skipped: ['nope'] }
    );
  });

  test('MIG-4: reference rewrites apply in order to the whole migrated body', () => {
    assert.strictEqual(
      buildMigratedIssueBody('Migrated from a/b#1', 'See #161 and #161.', [
        { from: '#161', to: 'a/b#161' }
      ]),
      'Migrated from a/b#1\n\n---\n\nSee a/b#161 and a/b#161.'
    );
    assert.strictEqual(
      applyReferenceRewrites('x#1 y#2', [
        { from: '#2', to: '#3' },
        { from: 'y#3', to: 'z#3' }
      ]),
      'x#1 z#3'
    );
  });

  test('MIG-5: an unusable mapping or issue list is a typed validation error', () => {
    assert.throws(() => parseLabelMapping('feature'), /map-label/);
    assert.throws(() => parseRefRewrite('=x'), /rewrite-ref/);
    assert.throws(() => parseIssueList(['1,x']), /issues/);
    assert.deepStrictEqual(parseIssueList(['1, 2,2', '3']), [1, 2, 3]);
  });

  test('MIG-6: a copied comment round-trips through its dedupe marker', () => {
    assert.strictEqual(
      hasCommentMigrationMarker(
        formatMigratedComment({ author: 'a', body: 'b' }, 'o/r', 7, 2),
        'o/r',
        7,
        2
      ),
      true
    );
    assert.strictEqual(hasCommentMigrationMarker('unrelated body', 'o/r', 7, 2), false);
  });

  test('MIG-7: the plan slug matches the bounded plan-folder slug', () => {
    assert.strictEqual(migrationPlanSlug('Phase 1: MVP'), 'phase-1-mvp');
    assert.strictEqual(migrationPlanSlug('Phase 1: MVP'), planSlugBounded('Phase 1: MVP'));
  });
});
