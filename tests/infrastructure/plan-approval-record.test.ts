/**
 * codeloop - the durable approval record (issue #525, #457 AC5/AC12)
 *
 * TR-10: the approval record rewrites the plan Status line to APPROVED and the
 * digest covers it.
 * TR-16: `createIfMissing: false` never clones a round row that was never
 * dispatched.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FilePlanGenerator } = require('../../dist/infrastructure');

describe('plan approval record (issue #525)', () => {
  let tempDir: string;
  let planPath: string;
  let summaryPath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-approval-record-'));
    planPath = path.join(tempDir, 'implementation_plan.md');
    fs.writeFileSync(
      planPath,
      '# [Implementation] - smoke\n\n**Issue:** #525\n**Status:** DRAFT | APPROVED\n\n- **Step 1:** no-op\n',
      'utf8'
    );
    const generator = new FilePlanGenerator();
    const made = generator.generateSummaryLog({
      targetDir: tempDir,
      projectName: 'smoke',
      issueNumber: 525
    });
    summaryPath = made.summaryPath;
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('the approval record rewrites the plan Status line to APPROVED and the digest covers it (#525)', () => {
    const generator = new FilePlanGenerator();

    assert.strictEqual(generator.markPlanApproved(planPath), true);
    assert.ok(fs.readFileSync(planPath, 'utf8').includes('**Status:** APPROVED'));
    assert.strictEqual(generator.markPlanApproved(planPath), false);

    const digest = generator.hashPlanDocument(planPath);
    assert.ok(digest);
    assert.strictEqual(generator.hashPlanContent(fs.readFileSync(planPath, 'utf8')), digest);
  });

  test('createIfMissing false never clones a round row that was never dispatched (#525)', () => {
    const generator = new FilePlanGenerator();

    assert.strictEqual(
      generator.updateSummaryLog(summaryPath, {
        stage: 'Implementation',
        round: 2,
        createIfMissing: false
      }),
      false
    );
    const summary = fs.readFileSync(summaryPath, 'utf8');
    assert.ok(!summary.includes('Implementation (round 1)'), summary);
    assert.ok(summary.includes('| 4. Implementation |'), summary);
  });
});
