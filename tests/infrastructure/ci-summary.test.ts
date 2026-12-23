/**
 * codeloop - Summary Await CI row and CI Status metric tests
 * (issue #575, TR-27)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FilePlanGenerator } = require('../../dist/infrastructure');

describe('Summary CI outcome (issue #575)', () => {
  test('summary log renders the Await CI row and CI status metric', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ci-summary-'));
    try {
      const generator = new FilePlanGenerator();
      const generated = generator.generateSummaryLog({
        targetDir: dir,
        projectName: 'Smoke App',
        issueNumber: 575
      });

      const before = fs.readFileSync(generated.summaryPath, 'utf8');
      assert.ok(before.includes('| 8. Await CI |'));

      const updated = generator.updateSummaryLog(generated.summaryPath, {
        stage: 'Await CI',
        status: 'COMPLETED',
        ciStatus: 'passed'
      });
      assert.strictEqual(updated, true);

      const content = fs.readFileSync(generated.summaryPath, 'utf8');
      assert.ok(content.includes('| 8. Await CI |'));
      assert.ok(content.includes('| 8. Await CI | CI Watch | - | COMPLETED | - |'), content);
      assert.ok(content.includes('- **CI Status:** passed'), content);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
