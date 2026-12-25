/**
 * codeloop - TriageDisposition without a pull request (issue #573)
 *
 * TD9 - a disposition with no pull request serializes, reloads and renders as task #N
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  TriageDisposition,
  formatTriageDispositionLine,
  TRIAGE_DISPOSITION_SURFACES
} = require('../../dist/domain');

const NOW = '2026-12-01T00:00:00.000Z';

describe('TriageDisposition issue anchor (issue #573)', () => {
  test('TD9: a disposition with no pull request serializes, reloads and renders as task #N', () => {
    const disposition = new TriageDisposition({
      issue: 900,
      action: 'completed',
      recordedAt: NOW,
      feedbackKeys: ['note:' + 'a'.repeat(64)]
    });

    const serialized = disposition.toJSON();
    assert.strictEqual('prNumber' in serialized, false);
    assert.strictEqual(serialized.issue, 900);

    const reloaded = TriageDisposition.fromJSON(serialized);
    assert.ok(reloaded, 'the no-PR disposition must reload');
    assert.deepStrictEqual(reloaded.toJSON(), serialized);

    for (const surface of TRIAGE_DISPOSITION_SURFACES) {
      const line = formatTriageDispositionLine(serialized, surface);
      assert.ok(!line.includes('PR #null'), `${surface} rendered PR #null: ${line}`);
      assert.ok(line.includes('task #900'), `${surface} did not render task #900: ${line}`);
    }
  });
});
