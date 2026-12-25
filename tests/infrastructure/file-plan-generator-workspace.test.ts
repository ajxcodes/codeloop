/**
 * codeloop - Package-scoped plan generator tests
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FilePlanGenerator } = require('../../dist/infrastructure');

const SANDBOXES: string[] = [];

afterEach(() => {
  for (const dir of SANDBOXES) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  SANDBOXES.length = 0;
});

describe('FilePlanGenerator package partitions', () => {
  test('FPG-WS1 package-scoped plans scaffold into separate package folders', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-plans-workspace-'));
    SANDBOXES.push(repo);

    const webPlan = new FilePlanGenerator({ packageName: 'web' }).scaffoldPlanDirectory({
      projectRoot: repo,
      issue: 611,
      title: 'Web task',
      type: 'implementation'
    });
    const apiPlan = new FilePlanGenerator({ packageName: 'api' }).scaffoldPlanDirectory({
      projectRoot: repo,
      issue: 611,
      title: 'Api task',
      type: 'implementation'
    });

    assert.ok(webPlan.planPath.includes(path.join('plans', 'web', '611-')));
    assert.ok(apiPlan.planPath.includes(path.join('plans', 'api', '611-')));
  });
});
