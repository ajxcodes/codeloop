/**
 * codeloop - approved plan integrity verdict (issue #525, #457 AC6/AC7)
 *
 * TR-9: an edited approved plan is STALE with both digests, while the
 * checkpoint snapshot keeps the approved bytes recoverable.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FilePlanGenerator } = require('../../dist/infrastructure');
const { assessApprovedPlanIntegrity } = require('../../dist/application');
const { normalizePlanForDigest } = require('../../dist/domain');

describe('approved plan integrity (issue #525)', () => {
  let tempDir: string;
  let planPath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-plan-integrity-'));
    planPath = path.join(tempDir, 'implementation_plan.md');
    fs.writeFileSync(
      planPath,
      '# [Implementation] - smoke\n\n**Issue:** #525\n**Status:** DRAFT | APPROVED\n\n- **Step 1:** no-op\n',
      'utf8'
    );
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('an edited approved plan is STALE with both digests while the checkpoint snapshot keeps the approved bytes (#525)', () => {
    const generator = new FilePlanGenerator();
    generator.markPlanApproved(planPath);
    const approvedDigest = generator.hashPlanDocument(planPath);
    assert.ok(approvedDigest, 'the approved plan must hash');
    const content = normalizePlanForDigest(fs.readFileSync(planPath, 'utf8'));
    const snapshot = {
      planPath,
      digest: approvedDigest,
      capturedAt: '2026-11-01T00:00:00.000Z',
      content
    };

    fs.appendFileSync(planPath, '\n- **Step 2:** a later run edited this row\n');

    const integrity = assessApprovedPlanIntegrity({
      snapshot,
      expectedDigest: approvedDigest,
      planPath,
      planGenerator: generator
    });

    assert.strictEqual(integrity.status, 'stale');
    assert.strictEqual(integrity.expectedDigest, approvedDigest);
    assert.ok(integrity.reason.includes('changed after approval'), integrity.reason);
    assert.ok(integrity.reason.includes('preserved in the checkpoint snapshot'), integrity.reason);
    assert.notStrictEqual(integrity.liveDigest, approvedDigest);

    // The approved bytes survive the edit: restoring them re-verifies.
    fs.writeFileSync(planPath, snapshot.content, 'utf8');
    const restored = assessApprovedPlanIntegrity({
      snapshot,
      expectedDigest: approvedDigest,
      planPath,
      planGenerator: generator
    });
    assert.strictEqual(restored.status, 'verified');
  });
});
