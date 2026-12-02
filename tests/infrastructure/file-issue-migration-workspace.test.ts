/**
 * codeloop - FileIssueMigrationWorkspace (issue #557)
 *
 * TR-21: the plan directory is renamed, created only on request, never
 * touched by a dry run, and an absent plans root is never created.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FileIssueMigrationWorkspace } = require('../../dist/infrastructure/file-issue-migration-workspace');

describe('FileIssueMigrationWorkspace (issue #557)', () => {
  test('MIG-21: the plan directory is renamed, created only on request, and never touched by a dry run', () => {
    const adapter = new FileIssueMigrationWorkspace();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-migrate-workspace-'));
    try {
      const plansDir = path.join(root, 'artifacts', 'plans');
      fs.mkdirSync(path.join(plansDir, '557-old-slug'), { recursive: true });

      const renamed = adapter.relocatePlanDirectory({
        workspaceDir: root,
        sourceIssue: 557,
        destIssue: 101,
        title: 'Old Slug',
        plansDir
      });
      assert.strictEqual(renamed.action, 'renamed');
      assert.strictEqual(fs.existsSync(path.join(plansDir, '557-old-slug')), false);
      assert.strictEqual(fs.existsSync(path.join(plansDir, '101-old-slug')), true);

      const absent = adapter.relocatePlanDirectory({
        workspaceDir: path.join(root, 'no-plans-root'),
        sourceIssue: 557,
        destIssue: 101,
        title: 'Old Slug',
        createIfMissing: true
      });
      assert.strictEqual(absent.action, 'none');

      const createPlansDir = path.join(root, 'second', 'artifacts', 'plans');
      fs.mkdirSync(createPlansDir, { recursive: true });
      const created = adapter.relocatePlanDirectory({
        workspaceDir: root,
        sourceIssue: 558,
        destIssue: 102,
        title: 'Created Target',
        plansDir: createPlansDir,
        createIfMissing: true
      });
      assert.strictEqual(created.action, 'created');
      assert.strictEqual(
        fs.existsSync(path.join(createPlansDir, '102-created-target')),
        true
      );

      // A dry run reports the rename and performs no filesystem write.
      fs.mkdirSync(path.join(plansDir, '557-old-slug'), { recursive: true });
      const dry = adapter.relocatePlanDirectory({
        workspaceDir: root,
        sourceIssue: 557,
        destIssue: 103,
        title: 'Old Slug',
        plansDir,
        dryRun: true
      });
      assert.strictEqual(dry.action, 'would-rename');
      assert.strictEqual(fs.existsSync(path.join(plansDir, '557-old-slug')), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
