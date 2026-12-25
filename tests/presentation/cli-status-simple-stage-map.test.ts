/**
 * codeloop - status --simple stage-map regression (issue #616, P7-SIMPLE-1)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const { seedTask } = require('../helpers/state-seed.ts');
const { STAGES, STAGE_TO_SIMPLE_STEP } = require('../../dist/domain');

const ISSUE = 616;
const NOW = '2026-12-25T00:00:00.000Z';
const EXPECTED_STEPS = ['Study', 'Build', 'Check', 'Ready'];

function seedSimpleStage(
  dir: string,
  stage: string,
  overrides: Record<string, unknown> = {}
): void {
  seedTask(dir, {
    issue: ISSUE,
    currentStage: stage,
    mode: 'standard',
    baseBranch: 'main',
    createdAt: NOW,
    updatedAt: NOW,
    history: [{ stage, timestamp: NOW }],
    ...overrides
  });
}

async function invokeSimpleStatus(
  dir: string,
  args: readonly string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  return runCliInSandbox(args, {
    dir,
    home: dir,
    env: { AGY_SUBAGENT: undefined }
  });
}

describe('status --simple stage-map contract (issue #616)', () => {
  test('P7-SIMPLE-1: status --simple maps every lifecycle stage to its four-step step in text and JSON', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-p7-simple-map-'));
    try {
      const allStages = Object.values(STAGES) as string[];
      assert.strictEqual(allStages.length, 13);
      assert.deepStrictEqual(
        allStages.slice().sort(),
        [
          'APPROVAL',
          'AWAIT_CI',
          'COMMIT',
          'COMPLETED',
          'DISCOVERY',
          'IMPLEMENT',
          'INGEST',
          'INITIALIZED',
          'INTERVIEW',
          'PLAN',
          'QUALITY_GATE',
          'REVIEW',
          'TRIAGE'
        ]
      );

      for (const stage of allStages) {
        seedSimpleStage(dir, stage);
        const text = await invokeSimpleStatus(dir, [
          'status',
          '--issue',
          String(ISSUE),
          '--simple',
          '--workspace',
          dir
        ]);
        assert.strictEqual(text.code, 0, `${stage}: ${text.stdout}\n${text.stderr}`);
        assert.ok(
          text.stdout.includes(`Step : ${STAGE_TO_SIMPLE_STEP[stage]}`),
          `${stage}: missing Step : ${STAGE_TO_SIMPLE_STEP[stage]}\n${text.stdout}`
        );

        const json = await invokeSimpleStatus(dir, [
          'status',
          '--issue',
          String(ISSUE),
          '--simple',
          '--json',
          '--workspace',
          dir
        ]);
        assert.strictEqual(json.code, 0, `${stage}: ${json.stdout}\n${json.stderr}`);
        const payload = JSON.parse(json.stdout);
        assert.ok(payload.simple, `${stage}: missing simple view`);
        assert.strictEqual(payload.simple.step, STAGE_TO_SIMPLE_STEP[stage], stage);
        assert.deepStrictEqual(
          payload.simple.steps.map((step: any) => step.name),
          EXPECTED_STEPS,
          stage
        );
        assert.strictEqual(
          payload.simple.steps.filter((step: any) => step.state === 'current').length,
          1,
          stage
        );
      }

      for (const stage of ['INTERVIEW', 'APPROVAL', 'COMMIT', 'TRIAGE']) {
        seedSimpleStage(dir, stage);
        const text = await invokeSimpleStatus(dir, [
          'status',
          '--issue',
          String(ISSUE),
          '--simple',
          '--workspace',
          dir
        ]);
        assert.strictEqual(text.code, 0, text.stderr);
        assert.ok(text.stdout.includes('waiting on you'), `${stage}: ${text.stdout}`);
        const json = await invokeSimpleStatus(dir, [
          'status',
          '--issue',
          String(ISSUE),
          '--simple',
          '--json',
          '--workspace',
          dir
        ]);
        assert.strictEqual(json.code, 0, json.stderr);
        const payload = JSON.parse(json.stdout);
        assert.strictEqual(payload.simple.waitingOnYou, true, stage);
        assert.ok(payload.simple.flags.includes('waiting on you'), stage);
      }

      seedSimpleStage(dir, 'APPROVAL', { mode: 'yolo' });
      const yoloJson = await invokeSimpleStatus(dir, [
        'status',
        '--issue',
        String(ISSUE),
        '--simple',
        '--json',
        '--workspace',
        dir
      ]);
      assert.strictEqual(yoloJson.code, 0, yoloJson.stderr);
      const yoloPayload = JSON.parse(yoloJson.stdout);
      assert.strictEqual(yoloPayload.simple.waitingOnYou, false);
      assert.ok(!yoloPayload.simple.flags.includes('waiting on you'));

      seedSimpleStage(dir, 'AWAIT_CI', {
        ciWatch: {
          headSha: 'sha',
          status: 'pending',
          checks: [],
          startedAt: NOW,
          completedAt: null,
          timedOut: false
        }
      });
      const pendingText = await invokeSimpleStatus(dir, [
        'status',
        '--issue',
        String(ISSUE),
        '--simple',
        '--workspace',
        dir
      ]);
      assert.strictEqual(pendingText.code, 0, pendingText.stderr);
      assert.ok(pendingText.stdout.includes('waiting on CI'), pendingText.stdout);
      const pendingJson = await invokeSimpleStatus(dir, [
        'status',
        '--issue',
        String(ISSUE),
        '--simple',
        '--json',
        '--workspace',
        dir
      ]);
      assert.strictEqual(pendingJson.code, 0, pendingJson.stderr);
      const pendingPayload = JSON.parse(pendingJson.stdout);
      assert.strictEqual(pendingPayload.simple.waitingOnYou, false);
      assert.ok(pendingPayload.simple.flags.includes('waiting on CI'));

      seedSimpleStage(dir, 'AWAIT_CI', {
        ciWatch: {
          headSha: 'sha',
          status: 'failed',
          checks: [],
          startedAt: NOW,
          completedAt: NOW,
          timedOut: false
        }
      });
      const failedText = await invokeSimpleStatus(dir, [
        'status',
        '--issue',
        String(ISSUE),
        '--simple',
        '--workspace',
        dir
      ]);
      assert.strictEqual(failedText.code, 0, failedText.stderr);
      assert.ok(failedText.stdout.includes('waiting on you'), failedText.stdout);
      assert.ok(failedText.stdout.includes('CI failed'), failedText.stdout);
      const failedJson = await invokeSimpleStatus(dir, [
        'status',
        '--issue',
        String(ISSUE),
        '--simple',
        '--json',
        '--workspace',
        dir
      ]);
      assert.strictEqual(failedJson.code, 0, failedJson.stderr);
      const failedPayload = JSON.parse(failedJson.stdout);
      assert.strictEqual(failedPayload.simple.waitingOnYou, true);
      assert.ok(failedPayload.simple.flags.includes('waiting on you'));
      assert.ok(failedPayload.simple.flags.includes('CI failed'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
