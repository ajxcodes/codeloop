/**
 * codeloop - `status` reports the approved plan record (issue #525, #457 AC6)
 *
 * TR-15: after a completed run's plan file is edited, `status` reports STALE
 * with the reason instead of silent drift, and VERIFIED before the edit.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { FilePlanGenerator } = require('../../dist/infrastructure');
const { normalizePlanForDigest } = require('../../dist/domain');
const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const { seedTask } = require('../helpers/state-seed.ts');

function initRepo(dir: string): void {
  execFileSync('git', ['init', '-q', '-b', 'main', '.'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'smoke@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Smoke'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir });
}

describe('status reports approved plan integrity (issue #525)', () => {
  test('status reports STALE with the reason after a completed run\'s plan file is edited (#525)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-plan-record-'));
    try {
      initRepo(dir);
      const planDir = path.join(dir, 'artifacts', 'plans', '525-smoke');
      fs.mkdirSync(planDir, { recursive: true });
      const planPath = path.join(planDir, 'implementation_plan.md');
      fs.writeFileSync(
        planPath,
        '# [Implementation] - smoke\n\n**Issue:** #525\n**Status:** DRAFT | APPROVED\n\n- **Step 1:** no-op\n',
        'utf8'
      );

      const generator = new FilePlanGenerator();
      generator.markPlanApproved(planPath);
      const digest = generator.hashPlanDocument(planPath);
      assert.ok(digest, 'the approved plan must hash');
      const content = normalizePlanForDigest(fs.readFileSync(planPath, 'utf8'));
      const stamp = '2026-11-01T00:00:00.000Z';

      seedTask(dir, {
        issue: 525,
        currentStage: 'COMPLETED',
        mode: 'standard',
        createdAt: stamp,
        updatedAt: stamp,
        history: [{ stage: 'COMPLETED', timestamp: stamp }],
        planDir,
        approvedPlanPath: planPath,
        approvedPlanDigest: digest,
        approvedPlanSnapshot: {
          planPath,
          digest,
          capturedAt: stamp,
          content
        }
      });

      const env = { AGY_SUBAGENT: undefined };
      const clean = await runCliInSandbox(['status', '--issue', '525'], {
        dir,
        mode: 'subprocess',
        env
      });
      assert.strictEqual(clean.code, 0, clean.stdout + clean.stderr);
      assert.match(clean.stdout, /Plan Record\s+: VERIFIED/);

      fs.appendFileSync(planPath, '\n- **Step 2:** a later run edited this row\n');

      const edited = await runCliInSandbox(['status', '--issue', '525'], {
        dir,
        mode: 'subprocess',
        env
      });
      assert.strictEqual(edited.code, 0, edited.stdout + edited.stderr);
      assert.match(edited.stdout, /Plan Record\s+: STALE/);
      assert.match(edited.stdout, /changed after approval/);
      assert.match(edited.stdout, /preserved in the checkpoint snapshot/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
