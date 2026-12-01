/**
 * codeloop - plan lifecycle record readers (issue #525, #456/#490)
 *
 * TR-3: `collectPlanRevisions` reports the `IMPLEMENT -> PLAN` revision and
 * its entry stage.
 * TR-7: the #471 history shape resolves exactly one dispatch per PLAN /
 * IMPLEMENT stage and one plan revision.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert');
const {
  STAGE_INITIALIZED,
  STAGE_DISCOVERY,
  STAGE_PLAN,
  STAGE_APPROVAL,
  STAGE_IMPLEMENT,
  STAGE_QUALITY_GATE,
  collectPlanRevisions,
  resolveStageDispatch
} = require('../../dist/domain');

describe('plan lifecycle record readers (issue #525)', () => {
  test('collectPlanRevisions reports the IMPLEMENT -> PLAN revision and its entry stage (#525)', () => {
    const history = [
      { stage: STAGE_INITIALIZED, timestamp: '2026-11-01T00:00:00.000Z' },
      { stage: STAGE_PLAN, timestamp: '2026-11-01T00:01:00.000Z' },
      { stage: STAGE_APPROVAL, timestamp: '2026-11-01T00:02:00.000Z' },
      { stage: STAGE_IMPLEMENT, timestamp: '2026-11-01T00:03:00.000Z' },
      { stage: STAGE_PLAN, timestamp: '2026-11-01T00:04:00.000Z' }
    ];

    const revisions = collectPlanRevisions(history);

    assert.strictEqual(revisions.length, 1);
    assert.strictEqual(revisions[0].enteredFrom, STAGE_IMPLEMENT);
    assert.strictEqual(revisions[0].dispatched, false);
  });

  test('the #471 history shape resolves exactly one dispatch per stage and one plan revision (#525)', () => {
    const history = [
      { stage: STAGE_INITIALIZED, timestamp: '2026-11-01T05:55:00.000Z' },
      { stage: STAGE_DISCOVERY, timestamp: '2026-11-01T05:55:10.000Z' },
      {
        stage: STAGE_PLAN,
        timestamp: '2026-11-01T05:55:13.143Z',
        metadata: {
          dispatchedRole: 'planner',
          dispatchedModel: 'pro',
          dispatchedAt: '2026-11-01T05:55:14.000Z'
        }
      },
      { stage: STAGE_APPROVAL, timestamp: '2026-11-01T06:02:00.000Z' },
      {
        stage: STAGE_IMPLEMENT,
        timestamp: '2026-11-01T06:02:25.174Z',
        metadata: {
          dispatchedRole: 'implementer',
          dispatchedModel: 'inherit',
          dispatchedAt: '2026-11-01T06:02:26.000Z'
        }
      },
      { stage: STAGE_PLAN, timestamp: '2026-11-01T06:06:54.681Z', metadata: { note: 'PLAN_DEVIATION' } },
      { stage: STAGE_APPROVAL, timestamp: '2026-11-01T06:09:00.000Z' },
      { stage: STAGE_IMPLEMENT, timestamp: '2026-11-01T06:10:49.758Z', metadata: { note: 'diff present' } },
      { stage: STAGE_QUALITY_GATE, timestamp: '2026-11-01T06:12:00.000Z' }
    ];

    assert.strictEqual(collectPlanRevisions(history).length, 1);
    assert.strictEqual(resolveStageDispatch(history, STAGE_PLAN, 1)?.role, 'planner');
    assert.strictEqual(resolveStageDispatch(history, STAGE_PLAN, 2), null);
    assert.strictEqual(resolveStageDispatch(history, STAGE_IMPLEMENT, 2), null);
  });
});
