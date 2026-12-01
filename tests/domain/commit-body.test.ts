/**
 * codeloop - Commit body drafting (issue #522, finding 4)
 *
 * The commit gate drafts a BODY from the run's own evidence: the approved
 * plan's summary paragraph and Test Register, plus the newest gate and review
 * verdicts. A plan that yields neither contributes nothing, and the body stays
 * `null` so `--create-pr` publishes exactly `Closes #N` (AC11).
 */

const { describe, test } = require('node:test');
const assert = require('node:assert');
const {
  extractPlanSummary,
  formatCommitBody
} = require('../../dist/domain');

/** The approved plan fixture: a Summary paragraph and one Test Register row. */
const FIXTURE_PLAN = `# [Implementation] - Task Plan

## 1. Summary & Acceptance Criteria

The commit gate drafts a body from the approved plan and the filed gate evidence.

### Test Register

- **TR-1** — **New test:** \`tests/domain/subject-truncation.test.ts\` :: \`a trailing quantifier is dropped\`
  - **Asserts:** \`assert.strictEqual(head, 'the plan guards');\`
`;

/**
 * An older gate attempt that was refused, then the passing gate the run filed,
 * then the reviewer's verdict — the scan must take the NEWEST of each.
 */
const FIXTURE_HISTORY = [
  {
    stage: 'QUALITY_GATE',
    timestamp: '2026-12-01T10:00:00.000Z',
    metadata: { gateVerdict: 'CHANGES_REQUESTED' }
  },
  {
    stage: 'QUALITY_GATE',
    timestamp: '2026-12-01T10:30:00.000Z',
    metadata: {
      gateVerdict: 'PASSED',
      gateTests: 'PASSED (173 passed)',
      gateSmokeChecks: [
        { id: 'S1', passed: true },
        { id: 'S2', passed: true }
      ]
    }
  },
  {
    stage: 'REVIEW',
    timestamp: '2026-12-01T11:00:00.000Z',
    metadata: { reviewVerdict: 'APPROVED' }
  }
];

describe('formatCommitBody (issue #522, finding 4)', () => {
  test('CB1: the approved plan summary and Test Register become the body (#522)', () => {
    const body = formatCommitBody({
      planContent: FIXTURE_PLAN,
      history: FIXTURE_HISTORY
    });

    assert.notStrictEqual(body, null);
    assert.ok(body.startsWith('## Summary\nThe commit gate drafts a body from the approved plan'));
    assert.ok(
      body.includes(
        '- TR-1: tests/domain/subject-truncation.test.ts :: a trailing quantifier is dropped'
      ),
      body
    );
    assert.ok(body.includes('## Test Evidence'), body);
    // The draft never carries a closing keyword; `execute-commit` appends one.
    assert.ok(!body.includes('Closes #'), body);
  });

  test('CB2: a missing or empty plan yields no body and no empty headers (#522)', () => {
    assert.strictEqual(formatCommitBody({ planContent: null, history: [] }), null);
    assert.strictEqual(
      formatCommitBody({
        planContent: '# Plan\n\n## 1. Context & Objectives\n\n- **Feature Overview:**\n',
        history: [{ metadata: { gateVerdict: 'PASSED', reviewVerdict: 'APPROVED' } }]
      }),
      null
    );
  });

  test('CB3: the newest gate and review entries are the verification lines (#522)', () => {
    const body = formatCommitBody({
      planContent: FIXTURE_PLAN,
      history: FIXTURE_HISTORY
    });

    assert.notStrictEqual(body, null);
    assert.ok(body.includes('- Gate: PASSED; tests: PASSED (173 passed); smoke: 2/2'), body);
    assert.ok(body.includes('- Review: APPROVED'), body);
    assert.ok(!body.includes('CHANGES_REQUESTED'), body);
  });

  test('extractPlanSummary reads prose, never structure (#522)', () => {
    assert.strictEqual(
      extractPlanSummary(FIXTURE_PLAN),
      'The commit gate drafts a body from the approved plan and the filed gate evidence.'
    );
    assert.strictEqual(extractPlanSummary(null), null);
    assert.strictEqual(extractPlanSummary(''), null);
  });
});
