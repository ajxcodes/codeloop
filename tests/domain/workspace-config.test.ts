/**
 * codeloop - Workspace Config Identity Value Object Tests
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const {
  selectWorkspacePackageIdentity,
  validateWorkspaceConfigIdentity,
  normalizeWorkspacePackagePath,
  matchesWorkspacePackagePath,
  ValidationError
} = require('../../dist/domain');

const identity = validateWorkspaceConfigIdentity({
  defaultPackage: 'web',
  packages: [
    { name: 'web', path: 'apps/web' },
    { name: 'admin', path: 'apps/web/admin' },
    { name: 'api', path: 'apps/api' }
  ]
});

describe('Workspace config identity', () => {
  test('WSC-1 selects the longest matching package path, then worktree package, then defaultPackage', () => {
    const selected = selectWorkspacePackageIdentity(identity, { relativeDir: 'apps/web/admin/src' });
    assert.strictEqual(selected.name, 'admin');

    const web = selectWorkspacePackageIdentity(identity, { relativeDir: 'apps/web' });
    assert.strictEqual(web.name, 'web');

    const byWorktree = selectWorkspacePackageIdentity(identity, { worktreePackage: 'api' });
    assert.strictEqual(byWorktree.name, 'api');

    const byDefault = selectWorkspacePackageIdentity(identity, {});
    assert.strictEqual(byDefault.name, 'web');

    assert.throws(
      () => selectWorkspacePackageIdentity(identity, { relativeDir: 'apps/unknown' }),
      ValidationError
    );
  });

  test('normalizes paths and rejects traversal, absolute and reserved segments', () => {
    assert.strictEqual(normalizeWorkspacePackagePath('./apps/web/'), 'apps/web');
    assert.strictEqual(normalizeWorkspacePackagePath('apps\\api'), 'apps/api');
    assert.strictEqual(normalizeWorkspacePackagePath('../outside'), null);
    assert.strictEqual(normalizeWorkspacePackagePath('/abs/path'), null);
    assert.strictEqual(normalizeWorkspacePackagePath('apps/../evil'), null);
    assert.strictEqual(normalizeWorkspacePackagePath('apps/.git'), null);
    assert.strictEqual(normalizeWorkspacePackagePath('node_modules/pkg'), null);
    assert.strictEqual(matchesWorkspacePackagePath('apps/web/nested', 'apps/web'), true);
    assert.strictEqual(matchesWorkspacePackagePath('apps/web2', 'apps/web'), false);
  });

  test('validation fails closed on missing defaultPackage, duplicates and bad branches', () => {
    assert.throws(
      () => validateWorkspaceConfigIdentity({ packages: [{ name: 'web', path: 'apps/web' }] }),
      ValidationError
    );
    assert.throws(
      () =>
        validateWorkspaceConfigIdentity({
          defaultPackage: 'web',
          packages: [
            { name: 'web', path: 'apps/web' },
            { name: 'web', path: 'apps/other' }
          ]
        }),
      ValidationError
    );
    assert.throws(
      () =>
        validateWorkspaceConfigIdentity({
          defaultPackage: 'web',
          packages: [
            { name: 'web', path: 'apps/web' },
            { name: 'api', path: 'apps/web' }
          ]
        }),
      ValidationError
    );
    assert.throws(
      () =>
        validateWorkspaceConfigIdentity({
          defaultPackage: 'web',
          packages: [{ name: 'web', path: 'apps/web', collectorBranch: 'bad branch..' }]
        }),
      ValidationError
    );
  });
});
